'use strict';
module.exports = {
  async status({ homey }) { return homey.app.getPublicStatus(); },
  async diagnostics({ homey }) { return { report: require('./lib/frameo-diagnostics').getReport(homey.app) }; },
  async refresh({ homey, body }) { const device = homey.app.getDevice(body?.id); await device.refreshDetails(); return device.publicStatus(); },
  async sendUrl({ homey, body }) { return homey.app.queueTransfer(homey.app.getDevice(body?.id), 'url', body?.url, body || {}); },
  async requestPermission({ homey, body }) { return homey.app.getDevice(body?.id).requestPermission(body?.access); },
  async galleryFrames({ homey }) {
    const app = homey.app;
    return { ...await app.gallery.frames(), deferred: app.transfers?.deferredStats?.() };
  },
  async galleryList({ homey, body }) {
    const page = await homey.app.gallery.list(body || {});
    const names = await homey.app.displayPhotos.names(body.id).catch(() => new Map());
    homey.app.gallery.ensureReadable?.(homey.app.getDevice(body.id), body.id);
    homey.app.gallery.snapshot?.(body.id, page.revision);
    return { ...page, items: page.items.map(item => names.has(item.id) ? { ...item, flowName: names.get(item.id) } : item) };
  },
  async galleryPreview({ homey, body }) { return homey.app.gallery.preview(body || {}); },
  async galleryDelete({ homey, body }) {
    const result = await homey.app.gallery.delete(body || {});
    if (result.deleted) await homey.app.displayPhotos.remove(body.id, result.mediaId).catch(() => {});
    return result;
  },
  async galleryDisplay({ homey, body }) { return homey.app.gallery.display(body || {}); },
  async gallerySaveFlowPhoto({ homey, body }) { return homey.app.displayPhotos.save(body || {}); },
  async galleryMode({ homey, body }) { return homey.app.gallery.setMode(body || {}); },
  async galleryCheckAccess({ homey, body }) { return homey.app.gallery.checkAccess(body || {}); },
  async galleryVisibility({ homey, body }) { return homey.app.gallery.visibility(body || {}); },
  async groupsList({ homey }) { return homey.app.groups.list(); },
  async groupsSave({ homey, body }) { return homey.app.groups.save(body || {}); },
  async groupsDelete({ homey, body }) { return homey.app.groups.delete(body?.id); },
  async transfersStart({ homey, body }) { return homey.app.transfers.start(body || {}); },
  async transfersManual({ homey, body }) {
    try { return await homey.app.transfers.enqueueManual(body || {}); }
    catch (error) {
      if (['QUEUE_FULL','TRANSFER_BATCH_EXPIRED','TRANSFER_SOURCE_INVALID','IMAGE_TOO_LARGE'].includes(error?.code))
        return { rejected: true, code: error.code };
      throw error;
    }
  },
  async transfersJob({ homey, query }) { return homey.app.transfers.get(query?.jobId); },
  async transfersHistory({ homey }) { return homey.app.transfers.history(); },
  async transfersRetry({ homey, body }) { return homey.app.getDevice(body?.frameId).retryPending(); },
  async transfersCancel({ homey, body }) {
    const device = homey.app.getDevice(body?.frameId);
    return homey.app.transfers.cancelWaiting(body?.jobId, device.getData().id);
  },
  async transfersClear({ homey }) { return homey.app.transfers.clear(); },
  async transfersFinish({ homey, body }) { return homey.app.transfers.finishBatch(body?.batchId); },
  async uploadsStart({ homey, body }) { return homey.app.uploads.start(body || {}); },
  async uploadsChunk({ homey, body }) { return homey.app.uploads.chunk(body || {}); },
  async uploadsFinish({ homey, body }) { return homey.app.uploads.finish(body || {}); },
  async uploadsAbort({ homey, body }) { return homey.app.uploads.abort(body || {}); },
};
