// Dónde vive el Excel de cada local (las mismas rutas que usan los scripts del
// CLI). Se muestran en la UI para que conectar una carpeta sea elegir la que ya
// dice la pantalla, sin tener que recordarla.

import { GROUP_IDS } from './employees'

// Desde el 22-oct-2026 cada local tiene su carpeta ASISTENCIA (misma estructura
// que scripts/carpetas.mjs); las carpetas viejas ya no existen.
const porLocal = carpeta => ({
  horarios: `OneDrive\\${carpeta}\\ASISTENCIA\\1 HORARIOS DEL GERENTE`,
  biometrico: `OneDrive\\${carpeta}\\ASISTENCIA\\2 BIOMETRICO`,
})

export const RUTAS_SUGERIDAS = {
  [GROUP_IDS.TUESDAY]: porLocal('TUESDAY AMERICA'),
  [GROUP_IDS.SBARRO_HUPER]: porLocal('SBARRO HUPERMALL'),
  [GROUP_IDS.SBARRO_AMERICA]: porLocal('SBARRO AMERICA'),
  [GROUP_IDS.SOS_POLLO]: porLocal('SOS POLLO PRADO'),
}

export const rutaSugerida = (groupId, tipo) => RUTAS_SUGERIDAS[groupId]?.[tipo] || null
