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
//  6. MQTT-Publish (optional, global für alle Tore) inkl. Last-Will/Availability
//  7. Debounce-Schutz gegen Doppel-Befehle
//  8. Sofort-Updates per Webhook (optional) statt nur Polling
//  9. Identify-Handler, sauberes Shutdown, Poll-Überlappungsschutz

import mqtt from 'mqtt';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(__dirname, 'package.json'), 'utf8'));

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
    this.gateInstances = [];
    this.gatesBySlug = new Map();

    if (this.gates.length === 0) {
      this.log.warn(`[${PLATFORM_NAME}] Kein "gates"-Array in der Config gefunden. Es wird nichts registriert.`);
    }

    this.mqttClient = null;
    this.mqttTopicPrefix = 'shelly-gate';
    if (this.config.mqtt && this.config.mqtt.url) {
      this.setupMqtt(this.config.mqtt);
    }

    // Feature 8: optionaler Webhook-Server für Sofort-Updates statt Polling
    this.webhookConfig = this.config.webhook || {};
    this.webhookServer = null;
    if (this.webhookConfig.enabled) {
      this.setupWebhookServer();
    }

    this.api.on('didFinishLaunching', () => {
      this.gates.forEach((gateConfig) => this.setupGate(gateConfig));
    });

    this.api.on('shutdown', () => {
      this.gateInstances.forEach((instance) => instance.destroy());
      if (this.webhookServer) {
        this.webhookServer.close();
      }
      if (this.mqttClient) {
        this.publishAvailability('offline');
        this.mqttClient.end();
      }
    });
  }

  setupMqtt(mqttConfig) {
    this.mqttTopicPrefix = mqttConfig.topicPrefix || 'shelly-gate';
    const availabilityTopic = `${this.mqttTopicPrefix}/availability`;
    try {
      this.mqttClient = mqtt.connect(mqttConfig.url, {
        username: mqttConfig.username,
        password: mqttConfig.password,
        reconnectPeriod: 5000,
        // Last-Will: Broker meldet uns automatisch als "offline", falls die
        // Verbindung unsauber abreißt (Absturz, Stromausfall, etc.)
        will: {
          topic: availabilityTopic,
          payload: 'offline',
          retain: true,
          qos: 0,
        },
      });
      this.mqttClient.on('connect', () => {
        this.log.info(`[${PLATFORM_NAME}] MQTT verbunden mit ${mqttConfig.url}`);
        this.publishAvailability('online');
      });
      this.mqttClient.on('error', (err) => {
        this.log.warn(`[${PLATFORM_NAME}] MQTT-Fehler: ${err.message}`);
      });
    } catch (err) {
      this.log.warn(`[${PLATFORM_NAME}] MQTT konnte nicht initialisiert werden: ${err.message}`);
      this.mqttClient = null;
    }
  }

  publishAvailability(state) {
    if (!this.mqttClient || !this.mqttClient.connected) return;
    this.mqttClient.publish(`${this.mqttTopicPrefix}/availability`, state, { retain: true });
  }

  publishMqtt(gateName, payload) {
    if (!this.mqttClient || !this.mqttClient.connected) return;
    const topic = `${this.mqttTopicPrefix}/${slugify(gateName)}/state`;
    this.mqttClient.publish(topic, payload, { retain: true });
  }

  // Feature 8: HTTP-Server, der eingehende Shelly-Webhooks entgegennimmt und
  // sofort einen Poll für das betroffene Tor auslöst, statt auf das nächste
  // reguläre Poll-Intervall zu warten.
  setupWebhookServer() {
    const port = this.webhookConfig.port || 8055;
    this.webhookServer = http.createServer((req, res) => {
      const slug = (req.url || '').replace(/^\/webhook\//, '').replace(/\/+$/, '').split('?')[0];
      const gate = this.gatesBySlug.get(slug);
      if (!gate) {
        res.writeHead(404).end('unknown gate');
        return;
      }
      res.writeHead(200).end('ok');
      gate.onWebhookHit();
    });
    this.webhookServer.on('error', (err) => {
      this.log.error(`[${PLATFORM_NAME}] Webhook-Server konnte nicht gestartet werden (Port ${port}): ${err.message}`);
    });
    this.webhookServer.listen(port, () => {
      this.log.info(`[${PLATFORM_NAME}] Webhook-Server hört auf Port ${port} (Pfad /webhook/<tor-slug>).`);
    });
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

    const instance = new GateAccessory(this.log, gateConfig, this.api, accessory, this);
    this.gateInstances.push(instance);
    this.gatesBySlug.set(instance.slug, instance);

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
    this.slug = slugify(config.name);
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
    this.polling = false; // Schutz gegen überlappende pollStatus()-Aufrufe
    this.currentState = this.Characteristic.CurrentDoorState.CLOSED;
    this.settleTimer = null;
    this.autoLockTimer = null;
    this.pollTimer = null;
    this.longOpenTimer = null;
    this.destroyed = false;

    this.setupServices();
    this.checkDeviceInfo();

    this.pollStatus();
    this.pollTimer = setInterval(() => this.pollStatus(), this.pollIntervalMs);

    if (this.platform.webhookConfig.enabled) {
      this.autoRegisterWebhook();
    }
  }

  setupServices() {
    const info = this.accessory.getService(this.Service.AccessoryInformation)
      || this.accessory.addService(this.Service.AccessoryInformation);
    info
      .setCharacteristic(this.Characteristic.Manufacturer, 'Shelly')
      .setCharacteristic(this.Characteristic.Model, 'Plus 1 (Gate Controller)')
      .setCharacteristic(this.Characteristic.SerialNumber, this.ip)
      .setCharacteristic(this.Characteristic.FirmwareRevision, pkg.version);

    // "Identifizieren" in der Home-App -> kurzer Logeintrag statt keiner Reaktion
    info.getCharacteristic(this.Characteristic.Identify)
      .onSet(() => {
        this.log.info(`[${this.name}] Identify angefordert (IP: ${this.ip}, Plugin v${pkg.version}).`);
      });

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

  // Einmaliger Kompatibilitäts-Check beim Start: Modell/Firmware loggen,
  // damit Abweichungen sofort auffallen statt erst bei kryptischen RPC-Fehlern.
  async checkDeviceInfo() {
    try {
      const info = await this.rpcGet('Shelly.GetDeviceInfo');
      this.log.info(`[${this.name}] Shelly erkannt: ${info.model || info.app || 'unbekanntes Modell'}, Firmware ${info.fw_id || info.ver || 'unbekannt'}, Gen ${info.gen ?? '?'}.`);
      if (info.gen && info.gen < 2) {
        this.log.warn(`[${this.name}] Gerät meldet Generation ${info.gen} - dieses Plugin ist für Gen2 (Plus/Pro) gebaut und wurde nicht mit Gen1 getestet.`);
      }
    } catch (err) {
      this.log.warn(`[${this.name}] Geräteinfo konnte beim Start nicht abgerufen werden: ${err.message}`);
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

  // POST-Variante für RPC-Aufrufe mit komplexeren Parametern (z. B. Arrays),
  // die über eine einfache Query-String-GET-Anfrage nicht zuverlässig
  // übertragen werden können (z. B. Webhook.Create).
  async rpcPost(method, params = {}) {
    const url = `http://${this.ip}/rpc`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 1, method, params }),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} bei ${url} (${method})`);
    }
    const data = await res.json();
    if (data.error) {
      throw new Error(`RPC-Fehler bei ${method}: ${JSON.stringify(data.error)}`);
    }
    return data.result;
  }

  // Feature 8: registriert bei Bedarf automatisch einen Webhook auf dem
  // Shelly, der bei Input-Änderungen sofort unseren Webhook-Server anstößt.
  async autoRegisterWebhook() {
    if (!this.platform.webhookConfig.autoRegister) return;
    if (!this.platform.webhookConfig.host) {
      this.log.warn(`[${this.name}] Auto-Registrierung des Webhooks übersprungen - "webhook.host" (IP dieses Homebridge-Hosts) ist nicht gesetzt.`);
      return;
    }
    const targetUrl = `http://${this.platform.webhookConfig.host}:${this.platform.webhookConfig.port || 8055}/webhook/${this.slug}`;
    try {
      const existing = await this.rpcGet('Webhook.List');
      const hooks = existing.hooks || [];
      const already = hooks.some((h) => Array.isArray(h.urls) && h.urls.includes(targetUrl));
      if (already) {
        this.log.info(`[${this.name}] Webhook bereits registriert (${targetUrl}).`);
        return;
      }
      await this.rpcPost('Webhook.Create', {
        cid: this.inputId,
        event: 'input.toggle_on',
        urls: [targetUrl],
        enable: true,
      });
      await this.rpcPost('Webhook.Create', {
        cid: this.inputId,
        event: 'input.toggle_off',
        urls: [targetUrl],
        enable: true,
      });
      this.log.info(`[${this.name}] Webhook automatisch registriert: ${targetUrl}`);
    } catch (err) {
      this.log.warn(`[${this.name}] Automatische Webhook-Registrierung fehlgeschlagen: ${err.message} - stattdessen bleibt reguläres Polling aktiv.`);
    }
  }

  // Feature 8: wird vom Webhook-Server aufgerufen, sobald der Shelly eine
  // Input-Änderung meldet - löst einen sofortigen Poll aus statt auf das
  // nächste reguläre Intervall zu warten.
  onWebhookHit() {
    this.log.debug?.(`[${this.name}] Webhook empfangen - sofortiger Status-Check.`);
    this.pollStatus();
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
    if (this.moving || this.polling) return; // während einer aktiven Bewegung oder laufendem Poll nicht überschreiben
    this.polling = true;
    try {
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
    } finally {
      this.polling = false;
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

  // Räumt beim Homebridge-Shutdown alle laufenden Timer auf, damit keine
  // verwaisten Handles/Intervalle übrig bleiben.
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    clearInterval(this.pollTimer);
    clearTimeout(this.settleTimer);
    clearTimeout(this.autoLockTimer);
    clearTimeout(this.longOpenTimer);
  }
}
