const MAX = 1100;
const MIN = 120;

export function partir(texto) {
  const salida = [];
  let resto = texto;
  while (resto.length > MAX) {
    let corte = resto.lastIndexOf('. ', MAX);
    if (corte < MAX / 2) corte = resto.lastIndexOf(' ', MAX);
    // Un token largo (por ejemplo, una URL) puede no tener ningún separador.
    // Avanzar al límite evita repetir el mismo texto indefinidamente.
    if (corte < 0) corte = MAX - 1;
    salida.push(resto.slice(0, corte + 1).trim());
    resto = resto.slice(corte + 1);
  }
  if (resto.trim().length >= MIN || !salida.length) salida.push(resto.trim());
  return salida.filter((trozo) => trozo.length >= MIN);
}
