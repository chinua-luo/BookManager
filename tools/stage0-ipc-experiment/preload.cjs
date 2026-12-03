'use strict'
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('probe', Object.freeze({ request: token => ipcRenderer.invoke('experiment:request', token), sandboxed: process.sandboxed === true }))
