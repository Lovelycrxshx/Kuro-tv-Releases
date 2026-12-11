'use strict';

/**
 * Bridge for the desktop player window. It is deliberately small: the player
 * receives one episode payload, reports progress, and asks the main process to
 * change episodes or open links.
 */

const { contextBridge, ipcRenderer } = require('electron');

const send = (channel, data) => ipcRenderer.send(channel, data);
const listen = (channel) => (callback) => {
  const handler = (_event, data) => callback(data);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('KuroPlayer', {
  ready: () => send('kuro:player:ready'),
  onPayload: listen('kuro:player:payload'),
  onServers: listen('kuro:player:servers'),
  onCommand: listen('kuro:player:command'),
  progress: (data) => send('kuro:player:progress', data),
  intro: (data) => send('kuro:player:intro', data),
  outro: (data) => send('kuro:player:outro', data),
  ended: (data) => send('kuro:player:ended', data),
  choose: (index) => send('kuro:player:choose', { index }),
  close: () => send('kuro:player:close'),
  referer: (code) => send('kuro:player:referer', code),
  external: (url) => send('kuro:player:external', url),
  title: (text) => send('kuro:player:title', text),
  state: (state) => send('kuro:player:state', state),
});
