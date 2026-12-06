'use strict';

const params = new URLSearchParams(location.search);
const server = params.get('server') || '';
const el = document.getElementById('server');
if (el) el.textContent = server;
