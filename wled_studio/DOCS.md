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

## Afspeellijsten

Een afspeellijst toont presets van één toestel na elkaar. Een duur van 0 seconden laat een stap staan. Een preset die in een afspeellijst zit, kun je pas verwijderen als je hem daaruit haalt.

## Timers

Een timer laat strips in een vaste tijd vollopen of leeglopen, bijvoorbeeld links en rechts van een loopbaan. Elke seconde komen er leds bij of gaan er uit. De timer verdeelt zelf het aantal leds over de tijd, ook als je de strip later langer maakt.

- **Strips**: voeg er een toe per kant. Hangen beide kanten aan één controller, gebruik dan "van led" en "tot led" om ze te verdelen. "Omgekeerd" laat een strip aan de andere kant beginnen.
- **Kleur**: één kleur, een kleur die met de tijd verandert (bv. van groen naar rood), of een vast verloop over de strip.
- **Start** terwijl de timer loopt, begint opnieuw. Een andere timer op dezelfde strip neemt het over.
- De timer verandert de presets niet. Daarna toont de strip weer wat ze ervoor deed. De helderheid is die van het toestel zelf.

**Op je dashboard:** kies **Kaart** naast de timer, kopieer de code en plak ze in Home Assistant bij "Kaart toevoegen", "Handmatig". Je krijgt knoppen voor Start en Reset, de resterende tijd en de duur.

Elke timer krijgt in Home Assistant een apparaat met `button.wled_timer_<naam>_start`, `button.wled_timer_<naam>_stop` (reset), `number.wled_timer_<naam>_duur` en sensoren voor de resterende tijd en de toestand (Stil, Loopt, Afgelopen). Zo start je hem met een fysieke knop:

```yaml
triggers:
  - trigger: state
    entity_id: binary_sensor.startknop
    from: "off"
    to: "on"
actions:
  - action: button.press
    target:
      entity_id: button.wled_timer_sprint_start
```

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
- **De timer loopt, maar de strip toont niets**: zet in WLED bij Config, Sync Interfaces "Receive UDP realtime" aan. Staat WLED in een apart netwerk, laat dan UDP-poort 21324 door.
- **Geen live beeld**: WLED stuurt het beeld naar één kijker tegelijk. Sluit de live-weergave in WLED zelf.
