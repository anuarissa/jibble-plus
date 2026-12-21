// Asistencia desde el aparato biométrico de un local en un rango: marcas + resolución
// de nombres (local con Jibble → alias/matcher a personId reales; sin Jibble →
// sintéticos). La usan Sueldos y la pestaña Asistencia: así las dos ven los mismos
// ids de fichaje (bio-<persona>-<fecha>) y las extras aprobadas y condonaciones
// valen en las dos (pedido de Anuar, 20-dic-2026: en América el sueldo sale del aparato).

import { useMemo } from 'react'
import { resolverPersonasBio, marcasToAttendance } from '../utils/biometrico'
import { marcasEnRango, personasBioDeLocal, useBioVersion } from '../utils/biometrico-store'
import { getAliasesBio } from '../utils/carpeta-horarios'
import { useAliasVersion } from './useAliasVersion'

const VACIO = { rows: [], noEncontrados: [], pendientes: [], avisos: [], nombresDuplicados: new Set() }

// groupId: local · iniStr/finStr: 'yyyy-MM-dd' (inclusive) · empleadosLocal: gente del local
// esLocalBio: local sin Jibble (sus personas son sintéticas) · aliasVersion: para recalcular
// cuando la pantalla resuelve un nombre (además del aviso global de alias).
export function useAsistenciaBio({ groupId, iniStr, finStr, empleadosLocal, esLocalBio, aliasVersion = 0 }) {
  const bioVersion = useBioVersion()
  const aliasGlobal = useAliasVersion()
  return useMemo(() => {
    if (!groupId || !iniStr || !finStr) return VACIO
    const personasBio = personasBioDeLocal(groupId)
    const empleadosJibble = esLocalBio ? [] : (empleadosLocal || []).filter(p => !p.synthetic)
    const marcas = marcasEnRango(groupId, iniStr, finStr)
    const { mapa, noEncontrados, pendientes, avisos } = resolverPersonasBio({
      groupId, personasBio, empleadosJibble, aliases: getAliasesBio(groupId), marcas,
    })
    // Días con marcas por id del aparato — se muestran junto al nombre para
    // distinguir a dos personas homónimas (ej. FABIOLA 26 días vs fabiola 2 días).
    const diasPorId = {}
    for (const m of marcas) diasPorId[m.idBio] = (diasPorId[m.idBio] || 0) + 1
    // Nombres repetidos en el aparato → el alias se guarda por id, no por nombre.
    const vistos = new Map()
    const nombresDuplicados = new Set()
    for (const p of personasBio) {
      const n = String(p.nombre || '').trim().toLowerCase()
      if (vistos.has(n) && vistos.get(n) !== String(p.idBio)) nombresDuplicados.add(n)
      else vistos.set(n, String(p.idBio))
    }
    return {
      rows: marcasToAttendance(marcas, { groupId, mapa }),
      noEncontrados,
      pendientes: pendientes.map(p => ({ ...p, dias: diasPorId[p.idBio] || 0 })),
      avisos,
      nombresDuplicados,
    }
  }, [groupId, iniStr, finStr, empleadosLocal, esLocalBio, bioVersion, aliasVersion, aliasGlobal])
}
