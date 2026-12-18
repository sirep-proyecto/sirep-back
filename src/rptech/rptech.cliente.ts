/**
 * Envía un reporte histórico revisado a RP-TECH (función importar-historico) y
 * deja el resultado en `reportes` de SIREP. Sin NestJS a propósito: lo usan el
 * servicio (bandeja) y el script de lote (scripts/migrar-revisados-rptech.mjs).
 *
 * Regla clave: `aprobado_rptech` solo se marca cuando RP-TECH confirma que lo
 * guardó (201 creado o 200 ya_existia). Antes se marcaba sin enviar nada.
 */
import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { esPDF, paginaParaGuardar, renderizarPaginasPDF } from '../escaneos/escaneos.util';
import { FilaReporte } from '../reportes/reportes.mapper';
import { EscaneoEnvio, ImagenEscaneoEnvio, construirEnvio, tipoDeArchivo } from './rptech.envio';

export const BUCKET_ESCANEOS = 'escaneos-originales';

export interface ConfigRptech {
  url: string;
  clave: string;
}

export type ResultadoEnvio =
  | { estado: 'importado'; rptechId: string; yaExistia: boolean }
  | { estado: 'observado'; codigo: string; detalle: unknown }
  | { estado: 'reintentar'; detalle: string }
  | { estado: 'clave_invalida' };

/** Lee RPTECH_URL y RPTECH_CLAVE. Sin las dos, no se envía nada. */
export function configDesdeEntorno(env: Record<string, string | undefined> = process.env): ConfigRptech | null {
  const url = env.RPTECH_URL?.trim();
  const clave = env.RPTECH_CLAVE?.trim();
  return url && clave ? { url, clave } : null;
}

function construirImagenEnvio(pagina: number, bytes: Buffer): ImagenEscaneoEnvio | string {
  const tipo = tipoDeArchivo(bytes);
  if (!tipo) return `La página ${pagina} del escaneo no es una imagen válida (JPG, PNG o WebP)`;
  return {
    pagina,
    tipo,
    // Se calcula sobre la imagen que se envía, así coincide siempre con lo que RP-TECH recibe.
    sha256: createHash('sha256').update(bytes).digest('hex'),
    contenido_base64: bytes.toString('base64'),
  };
}

async function descargarRutasComoImagenes(
  client: SupabaseClient,
  rutas: string[],
): Promise<ImagenEscaneoEnvio[] | string> {
  const imagenes: ImagenEscaneoEnvio[] = [];

  for (const ruta of rutas) {
    const { data, error } = await client.storage.from(BUCKET_ESCANEOS).download(ruta);
    if (error || !data) {
      return `No se pudo descargar la imagen del escaneo (${ruta}): ${error?.message ?? 'sin datos'}`;
    }
    const bytes = Buffer.from(await data.arrayBuffer());

    if (esPDF(bytes)) {
      try {
        const renderizadas = await renderizarPaginasPDF(bytes);
        for (const pngPagina of renderizadas) {
          const webp = await paginaParaGuardar(pngPagina);
          const img = construirImagenEnvio(imagenes.length + 1, webp);
          if (typeof img === 'string') return img;
          imagenes.push(img);
        }
      } catch (e) {
        return `No se pudo convertir el escaneo histórico a imágenes: ${(e as Error).message}`;
      }
      continue;
    }

    // RP-TECH recibe las páginas en WebP (o JPEG). Una foto antigua guardada tal cual (PNG o JPG,
    // a veces de varios MB) se convierte a WebP liviano antes de enviarla.
    let pagina: Buffer = bytes;
    if (tipoDeArchivo(bytes) !== 'image/webp') {
      try {
        pagina = await paginaParaGuardar(bytes);
      } catch (e) {
        return `No se pudo convertir la página ${imagenes.length + 1} a WebP: ${(e as Error).message}`;
      }
    }
    const img = construirImagenEnvio(imagenes.length + 1, pagina);
    if (typeof img === 'string') return img;
    imagenes.push(img);
  }

  return imagenes.length > 0 ? imagenes : 'El reporte no tiene imágenes escaneadas';
}

/**
 * Descarga las imágenes escaneadas del reporte (priorizando `metadatos.rutas_paginas` en WebP)
 * para nunca enviar un PDF pesado a RP-TECH. Si un reporte histórico antiguo solo conservara
 * un PDF en `ruta_original`, lo rasteriza a imágenes WebP antes de enviarlo.
 */
async function leerEscaneo(client: SupabaseClient, fila: FilaReporte): Promise<EscaneoEnvio | string> {
  const rutasPaginas = (fila.escaneo?.metadatos?.rutas_paginas ?? []).filter(
    (r): r is string => typeof r === 'string' && r.trim() !== '',
  );
  const original = fila.escaneo?.ruta_original?.trim() || null;

  if (rutasPaginas.length === 0 && !original) {
    return 'El reporte no tiene imágenes escaneadas';
  }

  let resultado =
    rutasPaginas.length > 0
      ? await descargarRutasComoImagenes(client, rutasPaginas)
      : await descargarRutasComoImagenes(client, [original!]);

  if (typeof resultado === 'string' && rutasPaginas.length > 0 && original && !rutasPaginas.includes(original)) {
    resultado = await descargarRutasComoImagenes(client, [original]);
  }

  if (typeof resultado === 'string') return resultado;

  return {
    paginas: resultado.length,
    imagenes: resultado,
  };
}

/** Hace el POST e interpreta la respuesta según el contrato (sección 6). */
export async function postear(
  cfg: ConfigRptech,
  cuerpo: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<ResultadoEnvio> {
  let res: Response;
  try {
    res = await fetchImpl(cfg.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sirep-clave': cfg.clave },
      body: JSON.stringify(cuerpo),
    });
  } catch (e) {
    // Si el archivo pasa de 10 MB, RP-TECH puede cerrar la conexión sin leerlo.
    return { estado: 'reintentar', detalle: `Sin respuesta de RP-TECH: ${(e as Error).message}` };
  }
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    /* respuesta sin JSON */
  }
  if ((res.status === 201 || res.status === 200) && json?.id) {
    return { estado: 'importado', rptechId: String(json.id), yaExistia: res.status === 200 };
  }
  if (res.status === 401) return { estado: 'clave_invalida' };
  if (res.status === 409 || res.status === 422 || res.status === 413) {
    return { estado: 'observado', codigo: json?.codigo ?? `http_${res.status}`, detalle: json?.campos ?? json?.motivo ?? null };
  }
  return { estado: 'reintentar', detalle: `RP-TECH respondió ${res.status} ${json?.codigo ?? ''}`.trim() };
}

/**
 * Envía un reporte y guarda el resultado en SIREP:
 * - importado: aprobado_rptech, bloqueado, importado_en y rptech_id;
 * - observado: estado observado con el motivo en rptech_error, para corregirlo;
 * - reintentar: queda como estaba, con el error en rptech_error;
 * - clave_invalida: no toca el reporte (el problema es la configuración).
 */
export async function enviarReporte(
  client: SupabaseClient,
  fila: FilaReporte,
  cfg: ConfigRptech,
  fetchImpl: typeof fetch = fetch,
): Promise<ResultadoEnvio> {
  const escaneo = await leerEscaneo(client, fila);
  const ahora = new Date().toISOString();
  if (typeof escaneo === 'string') {
    const r: ResultadoEnvio = { estado: 'observado', codigo: 'escaneo', detalle: escaneo };
    await actualizar(client, fila.id, {
      estado_reporte: 'observado',
      rptech_error: { codigo: r.codigo, detalle: r.detalle },
      rptech_enviado_en: ahora,
    });
    return r;
  }

  const resultado = await postear(cfg, construirEnvio(fila, escaneo), fetchImpl);

  if (resultado.estado === 'importado') {
    const respaldo =
      fila.datos_originales && Object.keys(fila.datos_originales).length > 0
        ? {}
        : { datos_originales: fila.campos_extraidos ?? {} };
    const marcado = await actualizar(client, fila.id, {
      estado_reporte: 'aprobado_rptech',
      bloqueado: true,
      importado_en: ahora,
      rptech_id: resultado.rptechId,
      rptech_error: null,
      rptech_enviado_en: ahora,
      // Respaldo local de lo leído, como hacía el cierre anterior.
      ...respaldo,
    });
    if (!marcado) {
      // RP-TECH YA lo guardó: aunque falle marcarlo aquí, se informa como importado y se
      // reintenta solo lo esencial para que la bandeja deje de mostrarlo "Por enviar".
      await actualizar(client, fila.id, { estado_reporte: 'aprobado_rptech', bloqueado: true, importado_en: ahora });
    }
    if (fila.escaneo?.id) await client.from('escaneos').update({ estado: 'completo' }).eq('id', fila.escaneo.id);
  } else if (resultado.estado === 'observado') {
    await actualizar(client, fila.id, {
      estado_reporte: 'observado',
      rptech_error: { codigo: resultado.codigo, detalle: resultado.detalle },
      rptech_enviado_en: ahora,
    });
  } else if (resultado.estado === 'reintentar') {
    await actualizar(client, fila.id, {
      rptech_error: { codigo: 'reintentar', detalle: resultado.detalle },
      rptech_enviado_en: ahora,
    });
  }
  return resultado;
}

/**
 * Actualiza el reporte y NO ignora el error: antes, si faltaba una columna (migración
 * 20261116100000_envio_rptech.sql sin aplicar) el reporte quedaba en "Por enviar" aunque
 * RP-TECH ya lo tuviera, sin ningún aviso. Devuelve si se guardó.
 */
async function actualizar(client: SupabaseClient, id: string, cambios: Record<string, unknown>): Promise<boolean> {
  const { error } = await client.from('reportes').update(cambios).eq('id', id);
  if (!error) return true;
  const faltaColumna = /column|columna|schema cache|PGRST204|42703/i.test(`${error.code ?? ''} ${error.message ?? ''}`);
  console.error(
    `[rptech] No se pudo actualizar el reporte ${id}: ${error.message}` +
      (faltaColumna ? ' — falta aplicar la migración supabase/migrations/20261116100000_envio_rptech.sql' : ''),
  );
  return false;
}

/** ¿Este reporte está listo para enviar? Histórico, sin pendientes y aún no importado. */
export function listoParaEnviar(fila: FilaReporte, tienePendientes: boolean): boolean {
  return (
    fila.origen === 'historico' &&
    !tienePendientes &&
    !fila.bloqueado &&
    fila.estado_reporte !== 'aprobado_rptech' &&
    fila.estado_reporte !== 'cerrado'
  );
}
