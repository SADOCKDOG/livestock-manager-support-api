import type { Usuario } from '../types';

export interface AlmacenUsuario {
  obtenerUsuario(userId: string): Promise<Usuario | null>;
  guardarUsuario(usuario: Usuario): Promise<void>;
  retirarIndiceEmail(email: string, userId: string): Promise<void>;
}

function correoNormalizado(email: string | null | undefined): string {
  return (email ?? '').trim().toLowerCase();
}

export async function guardarUsuarioYRetirarCorreoAnterior(
  almacen: AlmacenUsuario,
  usuario: Usuario,
  _actualizandoEmail: boolean,
): Promise<void> {
  const base = await almacen.obtenerUsuario(usuario.user_id);
  const correoPersistido =
    !_actualizandoEmail && !usuario.email ? base?.email ?? '' : usuario.email;
  await almacen.guardarUsuario({ ...usuario, email: correoPersistido });

  if (base?.email && correoNormalizado(base.email) !== correoNormalizado(correoPersistido)) {
    await almacen.retirarIndiceEmail(base.email, usuario.user_id);
  }
}
