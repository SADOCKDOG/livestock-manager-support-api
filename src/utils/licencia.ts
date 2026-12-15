import type { Usuario } from '../types';

export type EstadoLicencia = 'activa' | 'inactiva' | 'caducada';

export function estadoLicencia(
  usuario: Pick<Usuario, 'licencia_soporte_activa' | 'licencia_expira'>,
  ahora: number = Date.now(),
): EstadoLicencia {
  if (usuario.licencia_soporte_activa !== true) return 'inactiva';
  if (usuario.licencia_expira === null) return 'activa';
  const expira = Date.parse(usuario.licencia_expira);
  return Number.isFinite(expira) && expira > ahora ? 'activa' : 'caducada';
}
