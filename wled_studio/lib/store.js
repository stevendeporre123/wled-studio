'use strict';
const fs = require('node:fs');
const path = require('node:path');

/** JSON-bestand met atomische, gebundelde schrijfacties. */
class JsonFile {
  constructor(file, defaults) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let stored = {};
    if (fs.existsSync(file)) {
      try {
        stored = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        // Nooit stilzwijgend overschrijven: bewaar het beschadigde bestand.
        const copy = `${file}.beschadigd-${Date.now()}`;
        fs.renameSync(file, copy);
        console.error(`${file} is onleesbaar (${err.message}), bewaard als ${copy}`);
      }
    }
    this.data = { ...structuredClone(defaults), ...stored };
  }

  save() {
    clearTimeout(this.timer);
    this.timer = null;
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  saveSoon(ms = 1000) {
    this.timer ??= setTimeout(() => this.save(), ms);
  }

  flush() {
    if (this.timer) this.save();
  }
}

module.exports = { JsonFile };
