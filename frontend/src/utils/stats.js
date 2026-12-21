// Derivaciones / agregaciones a partir de los datos brutos de Jibble + config local.
// Consolida lógica que necesitan Dashboard, vistas por restaurante y comparativos.

import { startOfWeek, endOfWeek, format, isWithinInterval, parseISO, addDays, startOfMonth, endOfMonth, getDaysInMonth, getDate } from 'date-fns'
import { detectarTardanzasEnRango, minutosTarde, minutosDiff, calcularMulta } from './lateness'
import { planillaEmpleado, sumarHoras } from './payroll'
import { isoWeekKey, dayOfWeek, getTurnoEfectivo, getDefaultParaDia, normalizarCelda } from './turnos'
import { formatHora } from './format'
import { diaFueraDeContrato } from '../config/employees'

// De un conjunto de tramos, devuelve el startTime del tramo cuya entrada está
// MÁS CERCA del clockIn real. Para turnos partidos: así cada fichaje (mañana/tarde)
// se compara contra la entrada de SU tramo. Sin clockIn → primer tramo.
function startTimeDeTramoMasCercano(segments, clockIn) {
  if (!segments?.length) return null
  if (!clockIn) return segments[0].startTime
  let best = segments[0], bestDiff = Infinity
  for (const seg of segments) {
    const d = minutosDiff(seg.startTime, clockIn)
    const abs = d == null ? Infinity : Math.abs(d)
    if (abs < bestDiff) { bestDiff = abs; best = seg }
  }
  return best.startTime
}

// Construye el resolver getStartTimeForFichaje a partir de turnos + schedules + defaults.
// Devuelve "OFF" si el día está marcado off, "HH:MM" si hay hora programada, o null si no hay nada.
// En turnos partidos elige el tramo cuya entrada está más cerca del clockIn del fichaje.
export function buildStartTimeResolver(turnos, schedules, personOverrides = {}) {
  const schedByPerson = new Map((schedules || []).map(s => [s.personId, s]))
  return (fichaje) => {
    if (!fichaje?.date) return null
    const wk = isoWeekKey(fichaje.date)
    const dow = dayOfWeek(fichaje.date)
    const celda = normalizarCelda(turnos?.[wk]?.[fichaje.personId]?.[String(dow)])
    // Celda explícita: prevalece
    if (celda?.tipo === 'OFF') return 'OFF'
    if (celda?.segments) return startTimeDeTramoMasCercano(celda.segments, fichaje.clockIn)
    if (celda?.startTime) return celda.startTime
    // celda null o tipo:'default' → usar default por día del empleado
    const sched = schedByPerson.get(fichaje.personId)
    const def = getDefaultParaDia(fichaje.personId, dow, personOverrides, sched)
    if (def?.tipo === 'OFF') return 'OFF'
    if (def?.segments) return startTimeDeTramoMasCercano(def.segments, fichaje.clockIn)
    if (def?.startTime) return def.startTime
    return null
  }
}

export function semanaActual(now = new Date()) {
  const ini = startOfWeek(now, { weekStartsOn: 1 })
  const fin = endOfWeek(now, { weekStartsOn: 1 })
  return { ini, fin }
}

export function attendanceEnRango(attendance, ini, fin) {
  return (attendance || []).filter(a => {
    const d = parseISO(a.date)
    return isWithinInterval(d, { start: ini, end: fin })
  })
}

// Agrupa fichajes por personId.
export function groupByPerson(records) {
  const m = {}
  for (const r of records || []) {
    if (!m[r.personId]) m[r.personId] = []
    m[r.personId].push(r)
  }
  return m
}

// Tardanzas en un rango con flag .condonada aplicado desde el localStorage.
// `turnos` y `personOverrides` opcionales: usan turno custom + default por día del empleado.
export function tardanzasConCondonacion(attendance, schedules, condonaciones, ini, fin, turnos = null, personOverrides = {}) {
  const inRange = attendanceEnRango(attendance, ini, fin)
  // Siempre construir el resolver: aunque turnos sea null, los defaults por día sí afectan.
  const resolver = buildStartTimeResolver(turnos || {}, schedules, personOverrides)
  const detectadas = detectarTardanzasEnRango(inRange, schedules || [], resolver)
  return detectadas.map(t => {
    const c = condonaciones[t.id]
    return c?.condonada ? { ...t, condonada: true, motivoCondonacion: c.motivo } : t
  })
}

// Stats por restaurante para usar en RestaurantCard del Dashboard.
export function statsRestaurante({ group, people, attendance, schedules, active, tarifas, condonaciones, settings, turnos, personOverrides = {} }) {
  const empleadosLocal = (people || []).filter(p => p.groupId === group.id)
  const { ini, fin } = semanaActual()
  const semana = attendanceEnRango(attendance, ini, fin).filter(a => a.groupId === group.id)
  const fichados = (active || []).filter(a => a.groupId === group.id).length

  // Horas semana (todos los empleados)
  const horas = sumarHoras(semana)

  // Planilla estimada
  const fichajesPorPersona = groupByPerson(semana)
  const tardanzasFiltradas = tardanzasConCondonacion(attendance, schedules, condonaciones, ini, fin, turnos, personOverrides)
    .filter(t => t.groupId === group.id)
  const tardanzasPorPersona = groupByPerson(tardanzasFiltradas)
  let planillaTotal = 0
  for (const emp of empleadosLocal) {
    const sched = schedules?.find(s => s.personId === emp.id)
    const tarifa = tarifas[emp.id] ?? 0
    const r = planillaEmpleado(
      { ...emp, tarifa, expectedHoursPerWeek: sched?.expectedHoursPerWeek ?? 0 },
      fichajesPorPersona[emp.id] || [],
      tardanzasPorPersona[emp.id] || [],
      { multiplicadorExtra: settings.multiplicadorExtra },
    )
    planillaTotal += r.totalAPagar
  }

  // Puntualidad: % de fichajes a tiempo (sin tardanza activa) en la semana
  const totalFichajes = semana.length
  const conTardanza = tardanzasFiltradas.filter(t => !t.condonada).length
  const aTiempo = totalFichajes - conTardanza
  const puntualidad = totalFichajes > 0 ? Math.round((aTiempo / totalFichajes) * 100) : 100

  return {
    groupId: group.id,
    fichados,
    totalEmpleados: empleadosLocal.length,
    horasSemana: horas,
    planillaSemana: planillaTotal,
    puntualidad,
    tardanzasActivas: conTardanza,
  }
}

// Stats globales (todos los locales sumados)
export function statsGlobales({ groups, ...rest }) {
  let totalEmp = 0, horas = 0, planilla = 0, totalFich = 0, aTiempo = 0
  for (const g of groups || []) {
    const s = statsRestaurante({ group: g, ...rest })
    totalEmp += s.totalEmpleados
    horas += s.horasSemana
    planilla += s.planillaSemana
    totalFich += s.totalEmpleados // aproximación; mejor recalcular abajo
  }
  // Recalc puntualidad global desde tardanzas globales — solo de los locales visibles,
  // coherente con el resto de los KPIs (que iteran `groups` ya filtrado).
  const visibleIds = new Set((groups || []).map(g => g.id))
  const { ini, fin } = semanaActual()
  const tardanzasGlob = tardanzasConCondonacion(rest.attendance, rest.schedules, rest.condonaciones, ini, fin, rest.turnos, rest.personOverrides)
    .filter(t => visibleIds.has(t.groupId))
  const semana = attendanceEnRango(rest.attendance, ini, fin).filter(a => visibleIds.has(a.groupId))
  const totalFichG = semana.length
  const conTard = tardanzasGlob.filter(t => !t.condonada).length
  const punt = totalFichG > 0 ? Math.round(((totalFichG - conTard) / totalFichG) * 100) : 100
  return { totalEmpleados: totalEmp, horasSemana: horas, planillaSemana: planilla, puntualidadGlobal: punt }
}

// Resuelve un día de TURNO PARTIDO (≥2 tramos). Empareja, en orden, cada tramo con
// su sesión de fichaje (tramo[i] ↔ sesión[i]) y mide la tardanza de CADA tramo.
//   mins        = suma de minutos tarde de todos los tramos (para mostrar/totalizar)
//   multaDia    = suma de multas por tramo (escalonada por tramo, no por el total)
//   horas       = suma de duraciones reales de cada sesión (excluye el hueco)
//   salida/extra = se miden contra el ÚLTIMO tramo
function resolverDiaPartido({ segments, fichajesDelDia, condonaciones, extrasAprobadas, turnoCustom, day, dayStr }) {
  const SALIDA_TOLERANCE = 5
  const EXTRA_UMBRAL = 30
  const sesiones = [...fichajesDelDia].sort((a, b) =>
    new Date(a.clockIn || a.date) - new Date(b.clockIn || b.date))
  const primera = sesiones[0]
  const ultima = sesiones[sesiones.length - 1]
  const clockOut = ultima?.clockOut || null

  // Tardanza por tramo: asignación ordenada tramo[i] ↔ sesión[i]
  // minAntes: suma de minutos llegados ANTES de cada tramo (no pagables).
  let minsTotal = 0, maxMin = 0, multaDia = 0, minAntes = 0
  for (let i = 0; i < segments.length; i++) {
    const ses = sesiones[i]
    if (!ses?.clockIn) continue
    let m = minutosTarde(segments[i].startTime, ses.clockIn)
    if (condonaciones?.[ses.id]?.condonada) m = 0
    if (m > 0) { minsTotal += m; multaDia += calcularMulta(m); if (m > maxMin) maxMin = m }
    const diff = minutosDiff(segments[i].startTime, ses.clockIn)
    if (diff != null && diff < 0) minAntes += -diff
  }

  // Horas reales = suma de duraciones de cada sesión (sin contar el hueco entre tramos)
  let horas = 0
  const esHoy = dayStr === format(new Date(), 'yyyy-MM-dd')
  for (const s of sesiones) {
    if (s.clockIn && s.clockOut) horas += (new Date(s.clockOut) - new Date(s.clockIn)) / 3600000
    // Tramo sin cerrar: solo se estima si es HOY (ver resolverDia) — en días
    // pasados contar "hasta ahora" daba horas imposibles.
    else if (s.clockIn && !s.clockOut && esHoy) horas += (new Date() - new Date(s.clockIn)) / 3600000
  }

  // Horas programadas = suma de los tramos
  let horasProgramadas = 0
  for (const seg of segments) {
    const [sh, sm] = seg.startTime.split(':').map(Number)
    const [eh, em] = seg.endTime.split(':').map(Number)
    let d = (eh * 60 + em) - (sh * 60 + sm)
    if (d < 0) d += 24 * 60
    horasProgramadas += d / 60
  }

  // Salida: contra el fin del ÚLTIMO tramo
  const ultimaSeg = segments[segments.length - 1]
  const algunaSinSalida = sesiones.some(s => s.clockIn && !s.clockOut)
  const algunaSinEntrada = sesiones.some(s => !s.clockIn && s.clockOut)
  let salidaState = null, minSalidaDiff = null
  if (algunaSinSalida) salidaState = 'sinSalida'
  else if (algunaSinEntrada) salidaState = 'sinEntrada'
  else if (clockOut) {
    let diff = minutosDiff(ultimaSeg.endTime, clockOut)
    // Cierre pasada la medianoche (ver comentario en resolverDia): −12h+ = +X min después.
    if (diff != null && diff < -720) diff += 1440
    if (diff != null) {
      minSalidaDiff = diff
      if (diff > EXTRA_UMBRAL) salidaState = 'extras'
      else if (diff < -SALIDA_TOLERANCE) salidaState = 'temprano'
      else salidaState = 'aTiempo'
    }
  }

  // Registro incompleto: alguna sesión con solo ingreso o solo salida.
  const registroIncompleto = sesiones.some(s => (!!s.clockIn) !== (!!s.clockOut))

  let state = 'good'
  if (minsTotal > 0) state = maxMin < 15 ? 'warn' : 'bad'

  let motivoColor = 'aTiempo'
  if (salidaState === 'sinEntrada') motivoColor = 'sinSalida'
  else if (minsTotal > 0) motivoColor = 'tardeEntrada'
  else if (salidaState === 'sinSalida') motivoColor = 'sinSalida'
  else if (salidaState === 'temprano') motivoColor = 'salidaTemprana'
  else if (salidaState === 'extras') motivoColor = 'extras'

  // REGLAS DE LA CASA (Anuar, ago-2026): igual que en resolverDia —
  // lo llegado antes y lo quedado después del último tramo NO se paga;
  // >15 min después = extra aprobable (se paga COMPLETO si Anuar aprueba,
  // con opción de aprobar parcial).
  const revisarTemprano = minAntes >= 30
  const minDespues = Math.max(0, minSalidaDiff ?? 0)
  const extraAprobable = minDespues > 15 ? minDespues : 0
  // Tope de lo que se puede aprobar en un día normal: lo que estuvo de más (antes de cada tramo + después del último).
  const extraMax = minAntes + minDespues

  const anomalia = !!(registroIncompleto || horas > 16 || maxMin > 180 || minAntes > 180 ||
    (minSalidaDiff != null && minSalidaDiff < -180))
  const aprP = ultima ? extrasAprobadas?.[ultima.id] : null
  const { extraAprobada, extraDenegada, extraSugerido, minExtraAprobado, revisado } =
    decisionExtra(aprP, { anomalia, extraAprobable, extraMax, horasAbsurdas: horas > 16 && !registroIncompleto })
  // Desfase absurdo (>3 h) = horario mal cargado → no recortar, pagar horas crudas (día en rojo).
  const horasVentana = Math.max(0, horas - minAntes / 60 - minDespues / 60)
  const horasPagables = (registroIncompleto || horas > 16) ? horasProgramadas
    : anomalia ? horas
    : horasVentana
  const minExtraComputado = minExtraAprobado

  return {
    state, day, dayStr,
    fichaje: clockOut ? { ...primera, clockOut } : primera,
    horas, mins: minsTotal, multaDia,
    programadoStart: segments[0].startTime,
    programadoEnd: ultimaSeg.endTime,
    segments,
    salidaState, minSalidaDiff, minExtraComputado,
    minAntes, revisarTemprano, extraAprobable, extraMax, extraAprobada, extraDenegada, extraSugerido,
    extraKey: ultima?.id || null,   // attendanceId con el que se aprueba el extra
    horasProgramadas, horasPagables, registroIncompleto, anomalia, revisado,
    horasAprobadas: horasPagables + minExtraComputado / 60,   // lo que se paga ese día: su horario + lo aprobado
    motivoColor, turnoCustom, esPartido: true,
  }
}

// Helper interno: resuelve estado, mins tarde, horas y turno para un día.
// Prioridad: turno custom de la semana > default por día del empleado > schedule legacy.
function resolverDia({ emp, day, fichajesEmp, sched, condonaciones, extrasAprobadas, turnos, personOverrides = {}, weekKeyOverride }) {
  const dayStr = format(day, 'yyyy-MM-dd')
  const fichajesDelDia = fichajesEmp.filter(a => a.date === dayStr)
  const fich = fichajesDelDia[0]
  const dow = day.getDay() === 0 ? 7 : day.getDay()
  const wk = weekKeyOverride || isoWeekKey(day)

  // Antes de su ingreso o después de su baja (FECHAS_ALTA / FECHAS_BAJA): el día
  // no se evalúa aunque el cuaderno lo tenga en horario — nunca es falta.
  if (!fich && diaFueraDeContrato(emp.id, dayStr)) return { state: 'idle', day, dayStr, fueraDeContrato: true }

  const celdaTurno = normalizarCelda(turnos?.[wk]?.[emp.id]?.[String(dow)])
  let startTimeProgramado = null
  let endTimeProgramado = null
  let segmentsProgramado = null
  let programado = false
  let turnoCustom = false
  // sinHorario: no hay NINGUNA fuente real de horario para ese día (ni turno de la
  // semana, ni OFF explícito, ni defaultWeek del empleado). No se puede evaluar:
  // ni falta, ni tardanza, ni horas programadas. Distinto de "día libre" (OFF real).
  let sinHorario = false

  if (celdaTurno?.tipo === 'OFF') {
    programado = false  // OFF explícito
  } else if (celdaTurno?.startTime) {
    startTimeProgramado = celdaTurno.startTime
    endTimeProgramado = celdaTurno.endTime
    segmentsProgramado = celdaTurno.segments || null
    programado = true
    turnoCustom = true
  } else {
    // Sin celda explícita → usar default por día (defaultWeek > schedule real)
    const def = getDefaultParaDia(emp.id, dow, personOverrides, sched)
    if (def?.tipo === 'OFF') {
      programado = false
    } else if (def?.startTime) {
      startTimeProgramado = def.startTime
      endTimeProgramado = def.endTime
      segmentsProgramado = def.segments || null
      programado = true
    } else {
      sinHorario = true
    }
  }

  if (!programado) {
    // Sin horario cargado: si fichó, sus horas cuentan (no sabemos su turno);
    // si no fichó, no es falta — no sabemos si debía venir.
    if (sinHorario) {
      if (!fich) return { state: 'idle', day, dayStr, sinHorario: true, motivoColor: 'sinHorario' }
      const outRefSH = fich.clockOut ? new Date(fich.clockOut) : new Date()
      const horasSH = (outRefSH - new Date(fich.clockIn)) / 3600000
      const dudosoSH = !fich.clockIn || !fich.clockOut || horasSH > 16
      return {
        state: 'good', day, dayStr, fichaje: fich,
        // Sin horario no hay a qué compararlo: si el registro está incompleto no se
        // pueden estimar horas (tampoco se cobra el no-registro: el día no se evalúa).
        horas: dudosoSH ? 0 : horasSH,
        mins: 0,
        programadoStart: null, programadoEnd: null,
        salidaState: fich.clockOut ? null : 'sinSalida',
        minSalidaDiff: null,
        horasProgramadas: 0,
        horasPagables: dudosoSH ? 0 : horasSH,
        horasAprobadas: dudosoSH ? 0 : horasSH,
        registroIncompleto: false,
        anomalia: dudosoSH,
        sinHorario: true,
        motivoColor: 'sinHorario',
        turnoCustom: false,
      }
    }
    if (!fich) return { state: 'idle', day, dayStr }
    // Vino en su día libre. Si no cerró el fichaje (o da horas absurdas) no se
    // puede saber cuánto trabajó: horas 0 + anomalía, en vez de contar hasta
    // "ahora" (inflaba los totales un poco más cada día que pasaba).
    const outRef = fich.clockOut ? new Date(fich.clockOut) : new Date()
    const horasLibre = (outRef - new Date(fich.clockIn)) / 3600000
    const dudosoLibre = !fich.clockOut || horasLibre > 16
    return {
      state: 'good', day, dayStr, fichaje: fich,
      horas: dudosoLibre ? 0 : horasLibre,
      mins: 0,
      programadoStart: null, programadoEnd: null,
      salidaState: fich.clockOut ? null : 'sinSalida',
      minSalidaDiff: null,
      horasProgramadas: 0,
      // Si vino en su día libre se le pagan las horas que marcó (Anuar, 11-oct-2026).
      // Antes pagaba 0: cuando el gerente anotaba LIBRE y la persona igual trabajaba,
      // ese día se perdía (153 h = Bs 2.429 solo en Tuesday de sep-2026). Mismo
      // criterio que el día sin horario cargado: registro incompleto → 0 + anomalía.
      horasPagables: dudosoLibre ? 0 : horasLibre,
      horasAprobadas: dudosoLibre ? 0 : horasLibre,
      anomalia: dudosoLibre,
      motivoColor: 'diaLibreTrabajado',
      turnoCustom: false,
    }
  }
  if (!fich) return {
    state: 'idle', day, dayStr, falto: true,
    // Falta condonada (vacaciones/permiso justificado): sigue contando como
    // falta en la lista, pero NO se cobra la multa de Bs 110.
    faltaCondonada: !!condonaciones?.[claveCondonacionFalta(emp.id, dayStr)]?.condonada,
    motivoColor: 'falta',
    programadoStart: startTimeProgramado,
    programadoEnd: endTimeProgramado,
  }

  // TURNO PARTIDO: el día tiene ≥2 tramos. Se evalúa cada tramo por separado
  // (tardanza por tramo) y las horas/salida se calculan sobre todas las sesiones.
  if (segmentsProgramado && segmentsProgramado.length >= 2) {
    return resolverDiaPartido({ segments: segmentsProgramado, fichajesDelDia, condonaciones, extrasAprobadas, turnoCustom, day, dayStr })
  }

  // ENTRADA
  let state = 'good'
  let mins = 0
  const condonada = !!condonaciones?.[fich.id]?.condonada
  if (startTimeProgramado && fich.clockIn) {
    mins = minutosTarde(startTimeProgramado, fich.clockIn)
    if (mins > 0) state = mins < 15 ? 'warn' : 'bad'
    if (condonada) state = 'good'
  }

  const tieneEntrada = !!fich.clockIn
  const tieneSalida = !!fich.clockOut

  // SALIDA: comparar clockOut vs endTimeProgramado
  // Tolerancia: ±5 min "a tiempo". EXTRA solo si se quedó >30 min después
  // (regla del local: quedadas cortas no cuentan como hora extra).
  const SALIDA_TOLERANCE = 5
  const EXTRA_UMBRAL = 30
  let salidaState = null     // 'aTiempo' | 'temprano' | 'extras' | 'sinSalida' | 'sinEntrada'
  let minSalidaDiff = null   // signo: + = se quedó después, - = se fue antes
  if (tieneEntrada && !tieneSalida) {
    salidaState = 'sinSalida'
  } else if (!tieneEntrada && tieneSalida) {
    salidaState = 'sinEntrada'     // marcó solo salida (sin ingreso)
  } else if (tieneSalida && endTimeProgramado) {
    let diff = minutosDiff(endTimeProgramado, fich.clockOut)
    // CIERRE PASADA LA MEDIANOCHE: minutosDiff ancla la hora programada al día del
    // timestamp real, así que salir 00:30 con turno hasta 23:00 daba "salió 22h30
    // antes". Una "salida 12+ h antes" es en realidad +X min DESPUÉS del cierre
    // → cuenta como quedada (extra aprobable), igual que cualquier otra.
    if (diff != null && diff < -720) diff += 1440
    if (diff != null) {
      minSalidaDiff = diff
      if (diff > EXTRA_UMBRAL) salidaState = 'extras'
      else if (diff < -SALIDA_TOLERANCE) salidaState = 'temprano'
      else salidaState = 'aTiempo'
    }
  }

  // motivoColor combinado: prioriza la "razón principal" para visualización rápida.
  let motivoColor = 'aTiempo'
  if (salidaState === 'sinEntrada') motivoColor = 'sinSalida'  // registro incompleto (sin ingreso)
  else if (mins > 0) motivoColor = 'tardeEntrada'
  else if (salidaState === 'sinSalida') motivoColor = 'sinSalida'
  else if (salidaState === 'temprano') motivoColor = 'salidaTemprana'
  else if (salidaState === 'extras') motivoColor = 'extras'

  // Horas reales (si tiene ambos fichajes). Si falta uno, no son confiables.
  let horas = 0
  if (tieneEntrada && tieneSalida) {
    horas = (new Date(fich.clockOut) - new Date(fich.clockIn)) / 3600000
  } else if (tieneEntrada && !tieneSalida) {
    // Sin cerrar: solo tiene sentido estimar si es HOY (está trabajando ahora).
    // En días pasados el fichaje quedó abierto y contar "hasta ahora" daba horas
    // imposibles que CRECÍAN cada día (un 8-ago con 900 h en el reporte de
    // septiembre). Esos días se pagan por horario programado (horasPagables).
    horas = dayStr === format(new Date(), 'yyyy-MM-dd')
      ? (new Date() - new Date(fich.clockIn)) / 3600000
      : 0
  }

  // REGLAS DE LA CASA (Anuar, ago-2026):
  // - Llegar ANTES del horario no genera horas (la ventana pagable arranca en la
  //   hora programada). Si llegó ≥30 min antes → marcar para revisión.
  // - Quedarse DESPUÉS no se paga por defecto. >15 min = "extra aprobable"; si
  //   Anuar la aprueba se pagan TODOS los minutos (incluidos los primeros 15), y
  //   puede aprobar PARCIAL ("de tus 45 min te apruebo 30" → apr.minutos).
  const minAntes = (startTimeProgramado && fich.clockIn)
    ? Math.max(0, -(minutosDiff(startTimeProgramado, fich.clockIn) ?? 0)) : 0
  const revisarTemprano = minAntes >= 30
  const minDespues = Math.max(0, minSalidaDiff ?? 0)
  const extraAprobable = minDespues > 15 ? minDespues : 0
  // Tope de lo que se puede aprobar en un día normal: lo que estuvo de más = llegó antes + se quedó después
  // (Anuar, 20-dic-2026: si llegó antes con permiso, esos minutos también se pueden pagar).
  const extraMax = minAntes + minDespues

  // Horas programadas del día (para pagar días con registro incompleto u horas absurdas).
  let horasProgramadas = 0
  if (startTimeProgramado && endTimeProgramado) {
    const [sh, sm] = startTimeProgramado.split(':').map(Number)
    const [eh, em] = endTimeProgramado.split(':').map(Number)
    let mins2 = (eh * 60 + em) - (sh * 60 + sm)
    if (mins2 < 0) mins2 += 24 * 60   // cruza medianoche
    horasProgramadas = mins2 / 60
  }

  // Registro incompleto: marcó solo ingreso o solo salida → descuento fijo (no-registro).
  const registroIncompleto = (tieneEntrada && !tieneSalida) || (!tieneEntrada && tieneSalida)

  // Anomalía: dato sospechoso ACCIONABLE para revisar (no contamina totales).
  // No incluye cierres post-medianoche de turnos PM (eso es normal).
  const anomalia = !!(
    registroIncompleto ||           // marcó solo ingreso o solo salida
    horas > 16 ||                   // olvidó cerrar → horas absurdas
    mins > 180 ||                   // entró 3h+ tarde = horario mal configurado
    minAntes > 180 ||               // entró 3h+ antes = idem (ej. turno PM cargado a alguien que trabaja AM)
    (minSalidaDiff != null && minSalidaDiff < -180)  // salió 3h+ antes = idem
  )

  // Extras: aprobadas (total/parcial), denegadas, o — en días anómalos — lo que
  // Anuar decida a mano (ver decisionExtra).
  const apr = extrasAprobadas?.[fich.id]
  const { extraAprobada, extraDenegada, extraSugerido, minExtraAprobado, revisado } =
    decisionExtra(apr, { anomalia, extraAprobable, extraMax, horasAbsurdas: horas > 16 && !registroIncompleto })

  // Horas PAGABLES = ventana programada ∩ fichada: se descuenta lo llegado antes
  // y lo quedado después (el extra aprobado se suma aparte en la planilla).
  // En días incompletos u horas absurdas, se paga el horario programado.
  // Si el desfase es absurdo (>3 h) el horario cargado está MAL → no recortar:
  // se pagan las horas crudas y el día queda en rojo para corregir el horario.
  const horasVentana = Math.max(0, horas - minAntes / 60 - minDespues / 60)
  let horasPagables
  if (registroIncompleto || horas > 16) horasPagables = horasProgramadas
  else if (anomalia) horasPagables = horas
  else horasPagables = horasVentana

  // Compat: minExtraComputado ahora es el extra APROBADO (0 si no se aprobó).
  const minExtraComputado = minExtraAprobado

  return {
    state, day, dayStr, fichaje: fich, horas, mins,
    condonada,                      // la tardanza fue perdonada → no genera multa
    programadoStart: startTimeProgramado,
    programadoEnd: endTimeProgramado,
    salidaState,
    minSalidaDiff,
    minExtraComputado,
    minAntes,                       // llegó X min antes del horario (no pagados)
    revisarTemprano,                // ≥30 min antes → llamada de atención
    extraAprobable,                 // min COMPLETOS tras la salida (si >15) — lo que queda "por aprobar"
    extraMax,                       // tope de lo aprobable: llegó antes + se quedó después
    extraAprobada,                  // ya aprobado → suma minExtraComputado
    extraDenegada,                  // Anuar dijo que NO → deja de figurar como pendiente
    extraSugerido,                  // valor inicial del input de aprobación
    extraKey: fich.id,              // attendanceId con el que se aprueba el extra
    horasProgramadas,
    horasPagables,
    horasAprobadas: horasPagables + minExtraComputado / 60,  // lo que se paga ese día: su horario + lo aprobado
    registroIncompleto,
    anomalia,
    revisado,                       // día anómalo ya decidido por Anuar (aprobó o denegó)
    motivoColor,
    turnoCustom,
  }
}

// VISTA DÍA: detalle de un único día — un empleado por fila con horas exactas.
export function vistaDia({ empleados, attendance, schedules, dia, condonaciones, extrasAprobadas = null, turnos = null, personOverrides = {} }) {
  const filas = empleados.map(emp => {
    const sched = schedules.find(s => s.personId === emp.id)
    const fichajesEmp = (attendance || []).filter(a => a.personId === emp.id)
    const cell = resolverDia({ emp, day: dia, fichajesEmp, sched, condonaciones, extrasAprobadas, turnos, personOverrides })
    return { empleado: emp, ...cell }
  })
  return filas
}

// VISTA MES: filas = empleados, columnas = todos los días del mes.
export function tablaMensual({ empleados, attendance, schedules, mes, condonaciones, extrasAprobadas = null, turnos = null, personOverrides = {} }) {
  const ini = startOfMonth(mes)
  const numDias = getDaysInMonth(mes)
  const dias = Array.from({ length: numDias }, (_, i) => addDays(ini, i))

  const filas = empleados.map(emp => {
    const sched = schedules.find(s => s.personId === emp.id)
    const fichajesEmp = (attendance || []).filter(a => a.personId === emp.id)
    const cells = dias.map(day => resolverDia({ emp, day, fichajesEmp, sched, condonaciones, extrasAprobadas, turnos, personOverrides }))
    // Días anómalos (sin salida / horas absurdas): usar horas pagables, no las crudas
    // (una sesión sin cerrar sumaría horas hasta "ahora" e infla el total).
    const totalHoras = cells.reduce((acc, c) => acc + (c.anomalia ? (c.horasPagables || 0) : (c.horas || 0)), 0)
    const tardanzas = cells.filter(c => c.state === 'warn' || c.state === 'bad').length
    const aTiempo = cells.filter(c => c.state === 'good').length
    const faltas = cells.filter(c => c.falto).length
    return { empleado: emp, cells, totalHoras, tardanzas, aTiempo, faltas }
  })
  return { dias, filas }
}

// Datos para tabla semanal de asistencia: filas por empleado, columnas por día.
export function tablaSemanal({ empleados, attendance, schedules, ini, condonaciones, extrasAprobadas = null, turnos = null, personOverrides = {} }) {
  const dias = Array.from({ length: 7 }, (_, i) => addDays(ini, i))
  const weekKey = isoWeekKey(ini)
  const filas = empleados.map(emp => {
    const sched = schedules.find(s => s.personId === emp.id)
    const fichajesEmp = (attendance || []).filter(a => a.personId === emp.id)
    const cells = dias.map(day =>
      resolverDia({ emp, day, fichajesEmp, sched, condonaciones, extrasAprobadas, turnos, personOverrides, weekKeyOverride: weekKey })
    )
    // Días anómalos (sin salida / horas absurdas): usar horas pagables, no las crudas
    // (una sesión sin cerrar sumaría horas hasta "ahora" e infla el total).
    const totalHoras = cells.reduce((acc, c) => acc + (c.anomalia ? (c.horasPagables || 0) : (c.horas || 0)), 0)
    return { empleado: emp, cells, totalHoras }
  })
  return { dias, filas }
}

// Escala de descuentos (regla Anuar 21-ago-2026, todos los locales):
//   tardanza 1-10 min = 10 Bs · 11-20 = 20 Bs · 21+ = 30 Bs tope (utils/lateness.js)
export const MULTA_NO_REGISTRO = 40  // Bs por día con registro incompleto (marcó solo ingreso o solo salida)
export const MULTA_FALTA = 110       // Bs por día programado sin NINGÚN fichaje (además de no pagar esas horas)

// Tope de minutos extra que se pueden aprobar a mano en un día anómalo (12 h):
// protege de un typo ("5000") sin limitar ningún caso real.
export const MAX_EXTRA_MANUAL = 720

// Decisión de Anuar sobre las extras de un día. apr = extrasAprobadas[attendanceId]:
//   { aprobada: true, minutos }  → se pagan esos minutos
//   { denegada: true }           → no se pagan y el día deja de estar pendiente
// Días NORMALES: se aprueba hasta lo que ESTUVO DE MÁS = llegó antes + se quedó
// después (extraMax). Pedido de Anuar (20-dic-2026, video de Giuseppe el 06/11:
// horario 09:30–16:00, marcó 06:30–16:26): si llegó antes CON PERMISO hay que
// poder pagar esos minutos (90 de 206), no solo los 26 que se quedó. Nunca más
// de lo que estuvo. Sin extraMax (llamadas viejas) el tope es extraAprobable.
// Días ANÓMALOS (horas absurdas, horario mal cargado, registro incompleto): el
// cálculo automático no es confiable (pedido de Anuar 10-sep-2026) → los minutos
// aprobados son los que él escribe, sin tope contra lo calculado. Se sugiere lo
// que se quedó solo en "horas absurdas" (ahí se pagan las programadas y la
// salida sí es real); en horario mal cargado ya se pagan las horas fichadas
// completas, así que la sugerencia es 0 para no pagar dos veces.
export function decisionExtra(apr, { anomalia, extraAprobable, extraMax, horasAbsurdas }) {
  const extraAprobada = !!apr?.aprobada
  const extraDenegada = !extraAprobada && !!apr?.denegada
  const extraSugerido = anomalia ? (horasAbsurdas ? extraAprobable : 0) : extraAprobable
  const tope = Math.max(extraAprobable || 0, extraMax || 0)
  let minExtraAprobado = 0
  if (extraAprobada) {
    minExtraAprobado = anomalia
      ? Math.max(0, Math.min(MAX_EXTRA_MANUAL, Math.round(Number(apr.minutos) || 0)))
      : Math.max(0, Math.min(Number(apr.minutos ?? extraAprobable) || 0, tope))
  }
  return { extraAprobada, extraDenegada, extraSugerido, minExtraAprobado, revisado: anomalia && (extraAprobada || extraDenegada) }
}

// Clave del store de condonaciones para justificar una FALTA (vacaciones,
// permiso): las tardanzas se condonan por attendance.id; las faltas no tienen
// fichaje, así que se condonan por persona+día.
export const claveCondonacionFalta = (personId, dayStr) => `falta-${personId}-${dayStr}`

// Agrega retrasos (tiempo + multa Bs), extras (solo lo que pasa de 30 min/día),
// descuentos por no-registro y por faltas, y horas pagables de un conjunto de
// celdas resueltas. Base del cálculo monetario y de planilla.
//   minTarde:            suma de minutos de retraso de entrada (1–180; >180 = horario mal config, se ignora)
//   multaBs:             suma de multas por tardanza (10/20/30 Bs con tope). Se ACUMULA con lo demás.
//   horasExtra:          horas extra (solo >30 min/día, descartando días incompletos)
//   diasNoRegistro:      cantidad de días con registro incompleto
//   descuentoNoRegistro: 40 Bs × diasNoRegistro
//   diasFalta:           días programados YA PASADOS sin ningún fichaje (sin contar condonadas)
//   descuentoFaltas:     110 Bs × diasFalta
//   horasPagables:       horas que SÍ se pagan (días incompletos/absurdos → horario programado)
//   anomalias:           cantidad de días con datos a revisar
export function extrasYRetrasoDeCells(cells) {
  let minExtra = 0, minTarde = 0, multaBs = 0, anomalias = 0
  let diasNoRegistro = 0, descuentoNoRegistro = 0, horasPagables = 0
  let diasFalta = 0, descuentoFaltas = 0
  // Señales de revisión (reglas de la casa): extras sin aprobar y llegadas muy tempranas.
  let minExtraPendiente = 0, diasExtraPendiente = 0, diasTemprano = 0, minAntesTotal = 0
  const hoyStr = format(new Date(), 'yyyy-MM-dd')
  for (const c of (cells || [])) {
    horasPagables += c.horasPagables || 0
    if (c.registroIncompleto) { diasNoRegistro++; descuentoNoRegistro += MULTA_NO_REGISTRO }
    // Falta = día programado sin ningún fichaje, solo días YA pasados (hoy aún
    // puede venir). Condonada (vacaciones/permiso) → no se cobra.
    if (c.falto && c.dayStr < hoyStr && !c.faltaCondonada) { diasFalta++; descuentoFaltas += MULTA_FALTA }
    // Tardanza real (1–180 min): se acumula aunque el día sea incompleto. >180 = horario mal config.
    // La multa NO se cobra si la tardanza fue condonada. En turnos partidos la multa
    // viene precalculada por tramo (multaDia, que ya excluye los tramos condonados).
    if (c.mins > 0 && c.mins <= 180) {
      minTarde += c.mins
      if (!c.condonada) multaBs += (c.multaDia != null ? c.multaDia : calcularMulta(c.mins))
    }
    // Extra APROBADO: se paga en cualquier día (en los anómalos solo existe si
    // Anuar lo puso a mano). Pendiente = lo aprobable menos lo ya aprobado, solo
    // en días normales y no denegados (cubre aprobaciones PARCIALES).
    minExtra += c.minExtraComputado || 0
    if (!c.anomalia) {
      const pendiente = c.extraDenegada ? 0 : (c.extraAprobable || 0) - (c.minExtraComputado || 0)
      if (pendiente > 0) { minExtraPendiente += pendiente; diasExtraPendiente++ }
      // Llegada temprana: deja de ser señal de revisión cuando Anuar ya decidió el día (aprobó o denegó).
      if (c.revisarTemprano && !c.extraAprobada && !c.extraDenegada) { diasTemprano++; minAntesTotal += c.minAntes || 0 }
    }
    // Día anómalo ya decidido (aprobó o denegó) deja de contar como "a revisar".
    if (c.anomalia && !c.revisado) anomalias++
  }
  return { horasExtra: minExtra / 60, minExtra, minTarde, multaBs,
           diasNoRegistro, descuentoNoRegistro, diasFalta, descuentoFaltas,
           horasPagables, anomalias,
           minExtraPendiente, diasExtraPendiente, diasTemprano, minAntesTotal }
}

// Explica en lenguaje claro por qué un día "no cuadra" y qué se hizo con él.
// Devuelve null si el día está bien. Se muestra en rojo junto al día.
export function comentarioAnomalia(c) {
  if (!c) return null
  if (c.sinHorario) {
    if (c.anomalia) return 'Sin horario cargado y registro incompleto — no se pueden calcular sus horas. Carga la planilla del mes en Turnos.'
    if (c.fichaje) return 'Sin horario cargado: se pagan las horas fichadas, pero no se evalúa tardanza ni salida.'
    return 'Sin horario cargado ese día — no se evalúa (no cuenta como falta).'
  }
  if (!c.anomalia) return null
  // Orden: primero lo que rompe el dato del día, después lo que delata un horario mal cargado.
  if (c.salidaState === 'sinEntrada') return `Fichó salida sin entrada — se pagan las horas programadas y se descuentan ${MULTA_NO_REGISTRO} Bs por no-registro.`
  if (c.registroIncompleto) return `Fichó entrada pero no salida — se pagan las horas programadas y se descuentan ${MULTA_NO_REGISTRO} Bs por no-registro.`
  if (c.horas > 16) return 'Horas absurdas (olvidó cerrar el fichaje) — se pagan las horas programadas, no las fichadas.'
  if (c.mins > 180) return `Entró ${Math.floor(c.mins / 60)}h ${c.mins % 60}min tarde: el horario cargado no coincide con la realidad. No se cobra multa — revisa el Excel de turnos.`
  if (c.minAntes > 180) return `Marcó entrada ${Math.floor(c.minAntes / 60)}h ${c.minAntes % 60}min antes de su horario (${c.programadoStart}–${c.programadoEnd}): ese horario no es el que trabaja. Se pagan las horas fichadas sin recorte — corrige su horario en Empleados o carga el turno real del Excel.`
  if (c.minSalidaDiff != null && c.minSalidaDiff < -180) {
    const h = Math.round(Math.abs(c.minSalidaDiff) / 60)
    return `Salió ${h}h antes de su salida programada (${c.programadoStart}–${c.programadoEnd}): ese horario no es el que trabaja. Corrige su horario base en Empleados o carga el turno real del Excel.`
  }
  return 'Datos a revisar.'
}

// Convierte una "celda" resuelta (de vistaDia/tablaSemanal) a una fila plana
// con campos para exportar a Excel/CSV.
export function celdaToRow(empleado, c, nombreLocal) {
  if (c.state === 'idle' && !c.falto) {
    return {
      Fecha: c.dayStr,
      Empleado: empleado.fullName,
      Cargo: empleado.position || '',
      Local: nombreLocal,
      Estado: c.sinHorario ? 'Sin horario cargado' : 'Día libre',
      'Programado entrada': '',
      'Entrada real': '',
      'Min tarde': '',
      'Programado salida': '',
      'Salida real': '',
      'Diff salida (min)': '',
      'Horas trabajadas': '',
      'Min extra aprobado': '',
      'Horas aprobadas': '',
    }
  }
  if (c.falto) {
    return {
      Fecha: c.dayStr,
      Empleado: empleado.fullName,
      Cargo: empleado.position || '',
      Local: nombreLocal,
      Estado: 'No fichó',
      'Programado entrada': c.programadoStart || '',
      'Entrada real': '',
      'Min tarde': '',
      'Programado salida': c.programadoEnd || '',
      'Salida real': '',
      'Diff salida (min)': '',
      'Horas trabajadas': '',
      'Min extra aprobado': '',
      'Horas aprobadas': '',
    }
  }
  const estadoStr =
    c.motivoColor === 'aTiempo' ? 'A tiempo' :
    c.motivoColor === 'tardeEntrada' ? `Tarde entrada (+${c.mins}min)` :
    c.motivoColor === 'salidaTemprana' ? `Salió ${Math.abs(c.minSalidaDiff || 0)}min antes` :
    c.motivoColor === 'extras' ? `Quedó +${c.minSalidaDiff || 0}min extras` :
    c.motivoColor === 'sinSalida' ? 'Sin salida (activo)' :
    c.motivoColor === 'sinHorario' ? 'Sin horario cargado' :
    c.motivoColor === 'diaLibreTrabajado' ? 'Vino en día libre' : '—'
  return {
    Fecha: c.dayStr,
    Empleado: empleado.fullName,
    Cargo: empleado.position || '',
    Local: nombreLocal,
    Estado: estadoStr,
    'Programado entrada': c.programadoStart || '',
    'Entrada real': c.fichaje?.clockIn ? formatHora(c.fichaje.clockIn) : '',
    'Min tarde': c.mins || 0,
    'Programado salida': c.programadoEnd || '',
    'Salida real': c.fichaje?.clockOut ? formatHora(c.fichaje.clockOut) : '',
    'Diff salida (min)': c.minSalidaDiff != null ? c.minSalidaDiff : '',
    // 'Horas trabajadas' = lo que marcó (horas REALES). 'Horas aprobadas' = lo que se paga ese día:
    // su horario + los minutos extra aprobados (cambia con cada aprobación). Pedido de Anuar, 20-dic-2026.
    'Horas trabajadas': c.horas != null ? c.horas.toFixed(2) : '',
    'Min extra aprobado': c.minExtraComputado || 0,
    'Horas aprobadas': c.horasAprobadas != null ? c.horasAprobadas.toFixed(2) : '',
  }
}

export const EXPORT_COLUMNS_ASISTENCIA = [
  { label: 'Fecha', accessor: 'Fecha' },
  { label: 'Empleado', accessor: 'Empleado' },
  { label: 'Cargo', accessor: 'Cargo' },
  { label: 'Local', accessor: 'Local' },
  { label: 'Estado', accessor: 'Estado' },
  { label: 'Programado entrada', accessor: 'Programado entrada' },
  { label: 'Entrada real', accessor: 'Entrada real' },
  { label: 'Min tarde', accessor: 'Min tarde', numFmt: '0' },
  { label: 'Programado salida', accessor: 'Programado salida' },
  { label: 'Salida real', accessor: 'Salida real' },
  { label: 'Diff salida (min)', accessor: 'Diff salida (min)', numFmt: '0' },
  { label: 'Horas reales (marcadas)', accessor: 'Horas trabajadas', numFmt: '0.00' },
  { label: 'Min extra aprobado', accessor: 'Min extra aprobado', numFmt: '0' },
  { label: 'Horas aprobadas', accessor: 'Horas aprobadas', numFmt: '0.00' },
]
