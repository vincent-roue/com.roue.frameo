'use strict';

const Homey = require('homey');

class QueueDriver extends Homey.Driver {
  async onPairListDevices() {
    const seen = new Set(this.getDevices().map(device => device.getData().id));
    const candidates = [];
    for (const queue of this.homey.app.relay?.list() || []) {
      if (typeof queue?.id !== 'string' || !/^[a-f0-9]{64}$/i.test(queue.id) || seen.has(queue.id)) continue;
      if (typeof queue.name !== 'string' || !queue.name.trim()) continue;
      const minutes = queue.intervalMinutes;
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) continue;
      seen.add(queue.id);
      // Do not expose service state or configuration in the pairing view.
      candidates.push({ data: { id: queue.id }, name: queue.name.trim(), settings: { retry_minutes: minutes } });
    }
    return candidates;
  }
}

module.exports = QueueDriver;
