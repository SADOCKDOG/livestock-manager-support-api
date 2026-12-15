import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { estadoLicencia } from '../src/utils/licencia.ts';

const expira = '2030-01-01T00:00:00.000Z';
const ficha = { licencia_soporte_activa: true, licencia_expira: expira };

test('la licencia es activa justo antes de expirar', () => {
  assert.equal(estadoLicencia(ficha, Date.parse(expira) - 1), 'activa');
});

test('la licencia caduca exactamente en la fecha de expiración', () => {
  assert.equal(estadoLicencia(ficha, Date.parse(expira)), 'caducada');
});

test('una fecha inválida no conserva el derecho', () => {
  assert.equal(estadoLicencia({ ...ficha, licencia_expira: 'inválida' }, 0), 'caducada');
});

test('null conserva la compra sin caducidad', () => {
  assert.equal(estadoLicencia({ ...ficha, licencia_expira: null }, 0), 'activa');
});

test('una licencia no concedida permanece inactiva', () => {
  assert.equal(estadoLicencia({ ...ficha, licencia_soporte_activa: false }, 0), 'inactiva');
});
