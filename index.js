// homebridge-shelly-gate-b361
// Autor: gmihalca
// Custom Shelly Gen2 (Plus 1) Tor-/Garagensteuerung für Homebridge v2.
//
// Features:
//  1. Echte Obstruction Detection (Sensor stimmt nach Bewegung nicht mit Ziel überein)
//  2. "Not Responding" bei wiederholt fehlgeschlagener Sensorabfrage
//  3. Retry-Logik beim Relais-Trigger
//  4. Auto-Close-Pause-Schalter (eigener Switch pro Tor)
//  5. "Lange offen"-Warnung (eigener Kontaktsensor pro Tor, optional)
//  6. MQTT-Publish (optional, global für alle Tore)
//  7. Debounce-Schutz gegen Doppel-Befehle

import mqtt from 'mqtt';

const PLUGIN_NAME = 'homebridge-shelly-gate-control';
const PLATFORM_NAME = 'ShellyGateController';

export default (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, ShellyGatePlatform);
};

function slugify(name) {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

class ShellyGatePlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cachedAccessories = [];
    this.gates = Array.isArray(this.config.gates) ? this.config.gates : [];

    if (this.gates.length === 0) {
      this.log.warn(`[${PLATFORM_NAME}] Kein "gates"-Array in der Config gefunden. Es wird nichts registriert.`);
    }

    this.mqttClient = null;
    this.mqttTopicPrefix = 'shelly-gate';
    if (this.config.mqtt && this.config.mqtt.url) {
      this.setupMqtt(this.config.mqtt);
    }

    this.api.on('didFinishLaunching', () => {
      this.gates.forEach((gateConfig) => this.setupGate(gateConfig));
    });

    this.api.on('shutdown', () => {
      if (this.mqttClient) {
        this.mqttClient.end();
      }
    });
  }

  setupMqtt(mqttConfig) {
    this.mqttTopicPrefix = mqttConfig.topicPrefix || 'shelly-gate';
    try {
      this.mqttClient = mqtt.connect(mqttConfig.url, {
        username: mqttConfig.username,
        password: mqttConfig.password,
        reconnectPeriod: 5000,
      });
      this.mqttClient.on('connect', () => {
        this.log.info(`[${PLATFORM_NAME}] MQTT verbunden mit ${mqttConfig.url}`);
      });
      this.mqttClient.on('error', (err) => {
        this.log.warn(`[${PLATFORM_NAME}] MQTT-Fehler: ${err.message}`);
      });
    } catch (err) {
      this.log.warn(`[${PLATFORM_NAME}] MQTT konnte nicht initialisiert werden: ${err.message}`);
      this.mqttClient = null;
    }
  }

  publishMqtt(gateName, payload) {
    if (!this.mqttClient || !this.mqttClient.connected) return;
    const topic = `${this.mqttTopicPrefix}/${slugify(gateName)}/state`;
    this.mqttClient.publish(topic, payload, { retain: true });
  }

  // Wird von Homebridge beim Start für jedes zwischengespeicherte Accessory aufgerufen
  configureAccessory(accessory) {
    this.cachedAccessories.push(accessory);
  }

  setupGate(gateConfig) {
    if (!gateConfig.name || !gateConfig.ip) {
      this.log.error(`[${PLATFORM_NAME}] Gate-Eintrag ohne "name" oder "ip" wird übersprungen: ${JSON.stringify(gateConfig)}`);
      return;
    }

    const uuid = this.api.hap.uuid.generate(`shelly-gate-b361-${gateConfig.name}`);
    let accessory = this.cachedAccessories.find((a) => a.UUID === uuid);
    const isNew = !accessory;

    if (isNew) {
      accessory = new this.api.platformAccessory(gateConfig.name, uuid);
      this.log.info(`[${gateConfig.name}] Neues Accessory wird angelegt.`);
    } else {
      this.log.info(`[${gateConfig.name}] Bestehendes Accessory aus Cache geladen.`);
    }

    // eslint-disable-next-line no-new
    new GateAccessory(this.log, gateConfig, this.api, accessory, this);

    if (isNew) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    }
  }
}

class GateAccessory {
  constructor(log, config, api, accessory, platform) {
    this.log = log;
    this.platform = platform;
    this.name = config.name;
    this.ip = config.ip;
    this.switchId = config.switchId ?? 0;
    this.inputId = config.inputId ?? 0;
    this.openTimeMs = (config.openTime ?? 20) * 1000;
    this.closeTimeMs = (config.closeTime ?? 20) * 1000;
    this.pollIntervalMs = (config.pollInterval ?? 10) * 1000;
    this.autoLockDelayMs = config.autoLockDelay ? config.autoLockDelay * 1000 : 0;
    this.invertSensor = !!config.invertSensor;
    this.requestTimeoutMs = (config.requestTimeout ?? 5) * 1000;

    // Feature 3: Retry-Logik
    this.retryAttempts = config.retryAttempts ?? 2;
    this.retryDelayMs = (config.retryDelay ?? 2) * 1000;

    // Feature 2: Not-Responding-Schwelle
    this.pollFailureThreshold = config.pollFailureThreshold ?? 3;
    this.consecutivePollFailures = 0;

    // Feature 1: Obstruction Detection - Puffer nach Ablauf der erwarteten Bewegungszeit
    this.obstructionBufferMs = (config.obstructionBuffer ?? 8) * 1000;
    this.obstructed = false;

    // Feature 4: Auto-Close-Pause
    this.autoLockPaused = false;

    // Feature 5: "Lange offen"-Warnung (nur wenn konfiguriert)
    this.alertAfterMs = config.alertAfterMinutes ? config.alertAfterMinutes * 60 * 1000 : 0;
    this.openSince = null;
    this.longOpenTripped = false;

    // Feature 7: Debounce
    this.debounceMs = (config.debounce ?? 3) * 1000;
    this.lastCommandAt = 0;
    this.lastCommandValue = null;

    this.api = api;
    this.Characteristic = api.hap.Characteristic;
    this.Service = api.hap.Service;
    this.accessory = accessory;

    this.moving = false;
    this.currentState = this.Characteristic.CurrentDoorState.CLOSED;
    this.settleTimer = null;
    this.autoLockTimer = null;
    this.pollTimer = null;
    this.longOpenTimer = null;

    this.setupServices();

    this.pollStatus();
    this.pollTimer = setInterval(() => this.pollStatus(), this.pollIntervalMs);
  }

  setupServices() {
    const info = this.accessory.getService(this.Service.AccessoryInformation)
      || this.accessory.addService(this.Service.AccessoryInformation);
    info
      .setCharacteristic(this.Characteristic.Manufacturer, 'Shelly')
      .setCharacteristic(this.Characteristic.Model, 'Plus 1 (Gate Controller)')
      .setCharacteristic(this.Characteristic.SerialNumber, this.ip)
      .setCharacteristic(this.Characteristic.FirmwareRevision, '2.0.2');

    // Hauptservice: GarageDoorOpener
    this.service = this.accessory.getService(this.Service.GarageDoorOpener)
      || this.accessory.addService(this.Service.GarageDoorOpener, this.name);

    this.service.getCharacteristic(this.Characteristic.CurrentDoorState)
      .onGet(() => {
        // Feature 2: "Not Responding" simulieren, wenn Sensor wiederholt nicht antwortet
        if (this.consecutivePollFailures >= this.pollFailureThreshold) {
          throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
        return this.currentState;
      });

    this.service.getCharacteristic(this.Characteristic.TargetDoorState)
      .onSet((value) => this.handleTargetSet(value));

    this.service.getCharacteristic(this.Characteristic.ObstructionDetected)
      .onGet(() => this.obstructed);

    // Feature 4: eigener Schalter zum Pausieren des Auto-Close
    if (this.autoLockDelayMs > 0) {
      this.autoLockSwitch = this.accessory.getServiceById(this.Service.Switch, 'autoclose-switch')
        || this.accessory.addService(this.Service.Switch, `${this.name} Auto-Close`, 'autoclose-switch');
      this.autoLockSwitch.getCharacteristic(this.Characteristic.On)
        .onGet(() => !this.autoLockPaused)
        .onSet((value) => {
          this.autoLockPaused = !value;
          this.log.info(`[${this.name}] Auto-Close ${this.autoLockPaused ? 'pausiert' : 'aktiviert'}.`);
          if (this.autoLockPaused) {
            clearTimeout(this.autoLockTimer);
          }
        });
    }

    // Feature 5: "Lange offen"-Kontaktsensor, nur wenn konfiguriert
    if (this.alertAfterMs > 0) {
      this.longOpenSensor = this.accessory.getServiceById(this.Service.ContactSensor, 'long-open-sensor')
        || this.accessory.addService(this.Service.ContactSensor, `${this.name} Lange offen`, 'long-open-sensor');
      this.longOpenSensor.getCharacteristic(this.Characteristic.ContactSensorState)
        .onGet(() => (this.longOpenTripped
          ? this.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
          : this.Characteristic.ContactSensorState.CONTACT_DETECTED));
    }
  }

  async rpcGet(method, query = '') {
    const url = `http://${this.ip}/rpc/${method}${query}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(this.requestTimeoutMs) });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} bei ${url}`);
    }
    return res.json();
  }

  // Liefert true = Tor laut Sensor geschlossen, false = offen, null = nicht ermittelbar
  async readClosedFromSensor() {
    try {
      const data = await this.rpcGet('Input.GetStatus', `?id=${this.inputId}`);
      const raw = !!data.state;
      const closed = this.invertSensor ? !raw : raw;
      if (this.consecutivePollFailures > 0) {
        this.log.info(`[${this.name}] Sensor wieder erreichbar nach ${this.consecutivePollFailures} Fehlversuchen.`);
      }
      this.consecutivePollFailures = 0;
      return closed;
    } catch (err) {
      this.consecutivePollFailures += 1;
      this.log.warn(`[${this.name}] Sensorabfrage fehlgeschlagen (${this.consecutivePollFailures}x in Folge): ${err.message}`);
      if (this.consecutivePollFailures === this.pollFailureThreshold) {
        this.log.error(`[${this.name}] Schwelle erreicht - Accessory wird in HomeKit als "Keine Antwort" markiert.`);
      }
      return null;
    }
  }

  async pollStatus() {
    if (this.moving) return; // während einer aktiven Bewegung nicht überschreiben
    const closed = await this.readClosedFromSensor();
    if (closed === null) return;

    const newState = closed
      ? this.Characteristic.CurrentDoorState.CLOSED
      : this.Characteristic.CurrentDoorState.OPEN;

    if (newState !== this.currentState) {
      this.currentState = newState;
      this.service.updateCharacteristic(this.Characteristic.CurrentDoorState, newState);
      this.service.updateCharacteristic(
        this.Characteristic.TargetDoorState,
        closed ? this.Characteristic.TargetDoorState.CLOSED : this.Characteristic.TargetDoorState.OPEN,
      );
      this.log.info(`[${this.name}] Sensor meldet jetzt: ${closed ? 'geschlossen' : 'offen'}`);
      this.platform.publishMqtt(this.name, closed ? 'CLOSED' : 'OPEN');
      this.trackLongOpen(closed);
    }
  }

  // Feature 5: "Lange offen"-Timer verwalten
  trackLongOpen(closed) {
    if (!this.alertAfterMs) return;
    if (closed) {
      this.openSince = null;
      this.longOpenTripped = false;
      clearTimeout(this.longOpenTimer);
      if (this.longOpenSensor) {
        this.longOpenSensor.updateCharacteristic(
          this.Characteristic.ContactSensorState,
          this.Characteristic.ContactSensorState.CONTACT_DETECTED,
        );
      }
    } else {
      this.openSince = Date.now();
      clearTimeout(this.longOpenTimer);
      this.longOpenTimer = setTimeout(() => {
        this.longOpenTripped = true;
        this.log.warn(`[${this.name}] Ist seit ${this.alertAfterMs / 60000} Minuten offen.`);
        if (this.longOpenSensor) {
          this.longOpenSensor.updateCharacteristic(
            this.Characteristic.ContactSensorState,
            this.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED,
          );
        }
      }, this.alertAfterMs);
    }
  }

  // Feature 3: Trigger mit Retry-Logik
  async triggerRelay() {
    let lastError = null;
    for (let attempt = 0; attempt <= this.retryAttempts; attempt += 1) {
      try {
        await this.rpcGet('Switch.Set', `?id=${this.switchId}&on=true`);
        return;
      } catch (err) {
        lastError = err;
        this.log.warn(`[${this.name}] Trigger-Versuch ${attempt + 1}/${this.retryAttempts + 1} fehlgeschlagen: ${err.message}`);
        if (attempt < this.retryAttempts) {
          await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
        }
      }
    }
    throw lastError;
  }

  async handleTargetSet(value) {
    // Feature 7: Debounce - identischen Befehl innerhalb des Zeitfensters ignorieren
    const now = Date.now();
    if (value === this.lastCommandValue && (now - this.lastCommandAt) < this.debounceMs) {
      this.log.info(`[${this.name}] Doppelter Befehl innerhalb von ${this.debounceMs / 1000}s ignoriert.`);
      return;
    }
    this.lastCommandAt = now;
    this.lastCommandValue = value;

    // Obstruction-Anzeige bei jedem Bedienversuch zurücksetzen, auch wenn
    // der Befehl gleich darauf als No-Op erkannt wird (sonst bleibt die
    // Meldung "Obstruction Detected" hängen, bis das Tor sich mal bewegt).
    if (this.obstructed) {
      this.obstructed = false;
      this.service.updateCharacteristic(this.Characteristic.ObstructionDetected, false);
    }

    const wantOpen = value === this.Characteristic.TargetDoorState.OPEN;
    const closed = await this.readClosedFromSensor();

    if (wantOpen && closed === false) {
      this.log.info(`[${this.name}] Ignoriere Öffnen-Befehl - laut Sensor bereits offen.`);
      return;
    }
    if (!wantOpen && closed === true) {
      this.log.info(`[${this.name}] Ignoriere Schließen-Befehl - laut Sensor bereits geschlossen.`);
      return;
    }

    this.moving = true;
    this.obstructed = false;
    this.service.updateCharacteristic(this.Characteristic.ObstructionDetected, false);
    this.currentState = wantOpen
      ? this.Characteristic.CurrentDoorState.OPENING
      : this.Characteristic.CurrentDoorState.CLOSING;
    this.service.updateCharacteristic(this.Characteristic.CurrentDoorState, this.currentState);
    this.platform.publishMqtt(this.name, wantOpen ? 'OPENING' : 'CLOSING');
    this.log.info(`[${this.name}] ${wantOpen ? 'Öffne' : 'Schließe'} (Trigger wird gesendet)...`);

    try {
      await this.triggerRelay();
    } catch (err) {
      this.log.error(`[${this.name}] Trigger endgültig fehlgeschlagen nach allen Versuchen: ${err.message}`);
      this.moving = false;
      return;
    }

    const duration = wantOpen ? this.openTimeMs : this.closeTimeMs;
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(async () => {
      // Feature 1: Obstruction Detection - nach etwas Zusatzpuffer prüfen, ob Ziel erreicht wurde
      await new Promise((resolve) => setTimeout(resolve, this.obstructionBufferMs));
      const actualClosed = await this.readClosedFromSensor();
      this.moving = false;

      if (actualClosed !== null) {
        const reachedTarget = wantOpen ? actualClosed === false : actualClosed === true;
        if (!reachedTarget) {
          this.obstructed = true;
          this.service.updateCharacteristic(this.Characteristic.ObstructionDetected, true);
          this.currentState = this.Characteristic.CurrentDoorState.STOPPED;
          this.service.updateCharacteristic(this.Characteristic.CurrentDoorState, this.currentState);
          this.log.error(`[${this.name}] Hindernis erkannt - Ziel wurde nicht erreicht.`);
          this.platform.publishMqtt(this.name, 'OBSTRUCTED');
          return;
        }
      }

      await this.pollStatus();
      if (wantOpen) {
        this.scheduleAutoLock();
      } else {
        clearTimeout(this.autoLockTimer);
      }
    }, duration);
  }

  scheduleAutoLock() {
    if (!this.autoLockDelayMs || this.autoLockPaused) return;
    clearTimeout(this.autoLockTimer);
    this.log.info(`[${this.name}] Auto-Close in ${this.autoLockDelayMs / 1000}s geplant.`);
    this.autoLockTimer = setTimeout(async () => {
      if (this.autoLockPaused) {
        this.log.info(`[${this.name}] Auto-Close übersprungen - pausiert.`);
        return;
      }
      const closed = await this.readClosedFromSensor();
      if (closed === false) {
        this.log.info(`[${this.name}] Auto-Close wird jetzt ausgelöst.`);
        this.service.getCharacteristic(this.Characteristic.TargetDoorState)
          .setValue(this.Characteristic.TargetDoorState.CLOSED);
      } else if (closed === true) {
        this.log.info(`[${this.name}] Auto-Close übersprungen - Tor ist laut Sensor bereits zu.`);
      } else {
        this.log.warn(`[${this.name}] Auto-Close übersprungen - Sensorstatus nicht ermittelbar.`);
      }
    }, this.autoLockDelayMs);
  }
}
