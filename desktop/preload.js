'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// 沙箱化 preload 下 electron.clipboard 不可用，且主窗口会加载远端 HTTPS 网页，
// 因此仅对本地内置 file:// 页面暴露桥接，并把剪贴板写入委托给主进程 IPC。
if (window.location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('adminSetup', {
    submit(payload) {
      return ipcRenderer.invoke('admin-setup:submit', payload || {});
    },
    cancel() {
      ipcRenderer.send('admin-setup:cancel');
    },
  });

  contextBridge.exposeInMainWorld('connectionPage', {
    retry() {
      ipcRenderer.send('connection:retry');
    },
    settings() {
      ipcRenderer.send('connection:settings');
    },
    copyServer(text) {
      ipcRenderer.send('connection:copy', String(text || ''));
    },
  });
}
