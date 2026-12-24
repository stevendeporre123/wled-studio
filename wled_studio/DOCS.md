# WLED Studio

## Vooraf

- Eén of meer WLED-toestellen op hetzelfde netwerk als Home Assistant, met WLED 0.14 of nieuwer.
- De app **Mosquitto broker** en de integratie **MQTT**. Zonder MQTT werkt de editor wel, maar verschijnen de presets niet in Home Assistant.

## Eerste gebruik

1. Open **WLED Studio** in de zijbalk, ga naar **Toestellen** en kies **Toestel toevoegen**. De app zoekt meteen op het netwerk. Staat je toestel er niet bij, vul dan zijn IP-adres in.
2. Kies **Nieuwe preset**. De editor begint met wat de strip nu toont.
3. Met "Live op de strip" aan zie je elke wijziging meteen op de leds en bovenaan in het beeld. Annuleren zet de vorige stand terug.

## Presets

De presets staan op het WLED-toestel zelf. Ze blijven dus werken zonder deze app, en presets die je in WLED maakt, verschijnen hier vanzelf. Namen van effecten en hun regelaars komen van WLED en zijn Engels.

- **Segmenten** verdelen een strip in stukken met elk een eigen kleur en effect. "Tot led" telt zelf niet mee: van 0 tot 30 zijn dertig leds.
- **Helderheid en overgang mee bewaren**: zet dit uit als de preset de huidige helderheid moet laten staan.
- **Segmentindeling mee bewaren**: zet dit uit als de preset enkel kleuren en effecten mag wijzigen.
- **Kopieer** zet een preset over naar een ander toestel. De segmenten worden geschaald naar het aantal leds daar.

Zet je "Live op de strip" uit, dan toont de strip de preset toch heel even bij het opslaan: WLED kan enkel bewaren wat het op dat moment toont.

"WLED-commando" in de lijst is een preset met een API-opdracht. Die kun je hier activeren en verwijderen, maar enkel in WLED zelf bewerken.

### Bewaren vanuit Home Assistant

Stuur met de actie `mqtt.publish` een bericht naar `wled_studio/<mac>/preset/save/set`, met het MAC-adres van het toestel in kleine letters en zonder dubbele punten. De `state` heeft de vorm van de [JSON API van WLED](https://kno.wled.ge/interfaces/json-api/). Bestaat de naam al, dan wordt die preset vervangen.

```yaml
action: mqtt.publish
data:
  topic: wled_studio/a1b2c3d4e5f6/preset/save/set
  payload: >-
    {"name": "Blauw", "state": {"on": true, "bri": 255, "seg": [{"id": 0, "fx": 0, "col": [[0, 0, 255]]}]}}
```

Met `"show": true` toont de strip de preset meteen, met `"ib": false` blijft de helderheid erbuiten en met `"sb": true` gaat de segmentindeling mee.

## Afspeellijsten

Een afspeellijst toont presets van één toestel na elkaar. Een duur van 0 seconden laat een stap staan. Een preset die in een afspeellijst zit, kun je pas verwijderen als je hem daaruit haalt.

## Oefeningen

Een oefening neemt strips tijdelijk over, bijvoorbeeld links en rechts van een loopbaan. Daarna tonen ze weer wat ze ervoor deden. Presets veranderen niet, en de helderheid is die van het toestel zelf.

| Soort | Wat doet de strip | Bediening vanuit Home Assistant (naast Start en Stop) |
| --- | --- | --- |
| Timer | Loopt vol of leeg in een vaste tijd | `number.wled_timer_<naam>_duur` |
| Teller | Gaat bij elke tel een stap verder, tot het doel | `button.wled_teller_<naam>_tel`, `number.wled_teller_<naam>_doel` |
| Reactie | Licht kort op bij een gebeurtenis | `button.wled_reactie_<naam>_reageer` |
| Hartslagzones | Toont zone 1 tot 5, vanaf 50, 60, 70, 80 en 90 % van de maximale hartslag | `number.wled_hartslag_<naam>_hartslag` |
| Aan/uit-oefening | Een willekeurige strip gaat aan tot haar knop ingedrukt wordt | `button.wled_aanuit_<naam>_knop_1`, `_knop_2` enzovoort, of `_tik` voor de strip die nu aan is |
| Pacer (shuttle run) | Een lichtpunt loopt heen en weer op een vast of stijgend tempo | `number.wled_pacer_<naam>_tempo` |

- **Pacer:** meet de lengte van de baan die de strip beslaat en vul ze in, want daaruit volgt de snelheid van het lichtpunt. Na drie seconden aftellen vertrekt het. Het uiteinde licht op bij elk keerpunt, en het tempo stijgt enkel daar. Druk op Stop als de trainee niet meer kan volgen: het niveau, het aantal banen en de afstand blijven staan tot de volgende start. Op een korte baan kost keren veel tijd, dus begin met een laag tempo.
- **Dashboard:** kies **Kaart** naast de oefening, kopieer de code en plak ze in Home Assistant bij "Kaart toevoegen", "Handmatig".
- **Strips:** voeg er een toe per kant. Hangen beide kanten aan één controller, verdeel ze dan met "van led" en "tot led". "Omgekeerd" laat een strip aan de andere kant beginnen. Bij een aan/uit-oefening is elke strip een doel met een eigen knop.
- **Tegelijk:** oefeningen op andere leds lopen naast elkaar. Start je er een op leds die al in gebruik zijn, dan neemt die het over. Een reactie komt bovenop wat er loopt. Loopt er niets, dan is de rest van dat toestel even donker tijdens de reactie.
- **Start** tijdens een oefening begint opnieuw. Een teller start vanzelf bij de eerste tel.

Je koppelt sensoren en knoppen met een automatisering. Een druksensor of touchschakelaar (teller, reactie of aan/uit):

```yaml
triggers:
  - trigger: state
    entity_id: binary_sensor.druksensor_links
    from: "off"
    to: "on"
actions:
  - action: button.press
    target:
      entity_id: button.wled_reactie_druksensor_links_reageer
mode: queued
```

Een hartslagsensor:

```yaml
triggers:
  - trigger: state
    entity_id: sensor.hartslag
actions:
  - action: number.set_value
    target:
      entity_id: number.wled_hartslag_training_hartslag
    data:
      value: "{{ [states('sensor.hartslag') | int(0), 250] | min }}"
```

De zones zijn een vuistregel om de training te volgen, geen medisch advies. De reactietijd bevat ook de vertraging van je knop en je netwerk.

## In Home Assistant

Per toestel verschijnt een apparaat met:

| Entiteit | Voorbeeld | Doel |
| --- | --- | --- |
| Scene per preset en afspeellijst | `scene.wled_toonkast_welkom` | Oproepen vanuit dashboards en automatiseringen |
| Keuzelijst | `select.wled_toonkast_actieve_preset` | Toont de actieve preset; "Uit" dooft het toestel |

```yaml
actions:
  - action: scene.turn_on
    target:
      entity_id: scene.wled_toonkast_welkom
```

Verander je de naam van een preset, dan blijft de entiteit-ID dezelfde. De keuzelijst gebruikt de naam. Wil je ook een lamp met kleur en helderheid, voeg dan de gewone WLED-integratie van Home Assistant toe; die werkt naast deze app.

## Werkt het niet?

- **Geen toestellen gevonden**: zoeken werkt enkel binnen hetzelfde netwerk. Staan de leds in een apart (IoT-)netwerk, vul dan het IP-adres in en laat verkeer van Home Assistant naar dat netwerk toe.
- **"antwoordt een ander WLED-toestel"**: het IP-adres is veranderd. Kies **Toestel toevoegen**; de app zoekt opnieuw en past het adres aan. Geef het toestel best een vast adres in je router.
- **De oefening loopt, maar de strip toont niets**: zet in WLED bij Config, Sync Interfaces "Receive UDP realtime" aan. Staat WLED in een apart netwerk, laat dan UDP-poort 21324 door.
- **Geen live beeld**: WLED stuurt het beeld naar één kijker tegelijk. Sluit de live-weergave in WLED zelf.
