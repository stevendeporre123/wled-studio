# WLED Studio

Home Assistant-app om presets en afspeellijsten voor WLED-ledstrips te maken, live te bekijken en in Home Assistant te gebruiken.
De app zelf staat in `wled_studio/`, de handleiding in [DOCS.md](wled_studio/DOCS.md).

## Installeren

Nodig: Home Assistant OS met de app **Mosquitto broker** en de integratie **MQTT**.

1. Ga naar **Instellingen → Apps → App store**, menu rechtsboven, **Repositories**.
2. Voeg `https://github.com/stevendeporre123/wled-studio` toe.
3. Open **WLED Studio**, kies **Installeren** en daarna **Starten**. Home Assistant bouwt de app zelf; daarvoor is internet nodig.
4. Zet **Toon in zijbalk** aan.

## Ontwikkelen

```sh
cd wled_studio
npm install
npm test
npm run mock -- 8181 Toonkast 90                 # nagebootste strip met 90 leds op 127.0.0.1:8181
npm run mock -- 8182 Paneel 32x8                 # nagebootste matrix
DATA_DIR=./.data MQTT_HOST=localhost npm start   # http://localhost:8099
```
