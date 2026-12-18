import { createHash } from 'crypto';
import sharp from 'sharp';
import { IDS_CAMPOS_FORMULARIO } from '../escaneos/campos-formulario';
import { renderizarPaginasPDF } from '../escaneos/escaneos.util';
import { CampoGuardado, FilaReporte } from '../reportes/reportes.mapper';
import { configDesdeEntorno, enviarReporte, listoParaEnviar } from './rptech.cliente';

jest.mock('../escaneos/escaneos.util', () => ({
  ...jest.requireActual('../escaneos/escaneos.util'),
  renderizarPaginasPDF: jest.fn(),
}));

const WEBP_1 = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 pagina1');
const WEBP_2 = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 pagina2');
const CFG = { url: 'https://rptech.test/functions/v1/importar-historico', clave: 'clave-sirep' };

function fila(extra: Partial<FilaReporte> = {}): FilaReporte {
  const campos: Record<string, CampoGuardado> = Object.fromEntries(
    IDS_CAMPOS_FORMULARIO.map((id) => [id, { clave: id, valor: null, confianza: 'alta', noLeido: false, dudoso: false }]),
  );
  return {
    id: 'sirep-1', numero_talonario: '004512', origen: 'historico', cliente: null, fecha: null, serie_equipo: null,
    tecnico_asignado: null, campos_extraidos: campos, creado_en: '', actualizado_en: '',
    escaneo: {
      id: 'esc-1',
      ruta_original: 'emp/1_orig.pdf',
      paginas: 2,
      enviado_por: null,
      estado: 'completo',
      creado_en: '',
      metadatos: { rutas_paginas: ['emp/1_pag_1.webp', 'emp/1_pag_2.webp'] },
    },
    ...extra,
  };
}

/** Supabase simulado: guarda cada update y entrega las imágenes de Storage por ruta. */
function supabaseFalso(
  archivos: Record<string, Buffer> | Buffer | null = { 'emp/1_pag_1.webp': WEBP_1, 'emp/1_pag_2.webp': WEBP_2 },
  sinColumnasRptech = false,
) {
  const updates: { tabla: string; datos: any; id: any }[] = [];
  const downloads: string[] = [];
  const client: any = {
    storage: {
      from: () => ({
        download: async (ruta: string) => {
          downloads.push(ruta);
          const buf = Buffer.isBuffer(archivos) ? archivos : archivos ? archivos[ruta] ?? null : null;
          return buf
            ? { data: new Blob([new Uint8Array(buf)]), error: null }
            : { data: null, error: { message: 'Object not found' } };
        },
      }),
    },
    from: (tabla: string) => ({
      update: (datos: any) => ({
        eq: async (_c: string, id: any) => {
          // Base sin la migración del envío: rechaza cualquier update que traiga columnas rptech_*
          if (sinColumnasRptech && Object.keys(datos).some((k) => k.startsWith('rptech_'))) {
            return { error: { code: 'PGRST204', message: "Could not find the 'rptech_id' column of 'reportes' in the schema cache" } };
          }
          updates.push({ tabla, datos, id });
          return { error: null };
        },
      }),
    }),
  };
  return { client, updates, downloads };
}

const responder = (status: number, cuerpo: unknown) =>
  jest.fn(async () => new Response(JSON.stringify(cuerpo), { status, headers: { 'Content-Type': 'application/json' } }));

describe('Envío a RP-TECH', () => {
  it('solo se configura con URL y clave', () => {
    expect(configDesdeEntorno({ RPTECH_URL: 'u', RPTECH_CLAVE: 'c' })).toEqual({ url: 'u', clave: 'c' });
    expect(configDesdeEntorno({ RPTECH_URL: 'u' })).toBeNull();
  });

  it('envía la clave y el arreglo de imágenes escaneadas por página (sin descargar ni enviar PDF)', async () => {
    const { client, downloads } = supabaseFalso();
    const fetchFalso = responder(201, { id: 'rt-1', resultado: 'creado' });
    await enviarReporte(client, fila({ cliente_id: 'c-sirep' }), CFG, fetchFalso as any);
    const [url, init] = fetchFalso.mock.calls[0] as any;
    const cuerpo = JSON.parse(init.body);
    expect(url).toBe(CFG.url);
    expect(init.headers['x-sirep-clave']).toBe('clave-sirep');
    expect(downloads).toEqual(['emp/1_pag_1.webp', 'emp/1_pag_2.webp']);
    expect(cuerpo.version).toBe(2);
    expect(cuerpo.escaneo.paginas).toBe(2);
    expect(cuerpo.escaneo.imagenes).toHaveLength(2);
    expect(cuerpo.escaneo.imagenes[0]).toEqual({
      pagina: 1,
      tipo: 'image/webp',
      sha256: createHash('sha256').update(WEBP_1).digest('hex'),
      contenido_base64: WEBP_1.toString('base64'),
    });
    expect(cuerpo.escaneo.imagenes[1]).toEqual({
      pagina: 2,
      tipo: 'image/webp',
      sha256: createHash('sha256').update(WEBP_2).digest('hex'),
      contenido_base64: WEBP_2.toString('base64'),
    });
    expect(cuerpo).not.toHaveProperty('cliente_id');
  });

  it('si un reporte antiguo solo tiene ruta_original en PDF, lo convierte a imágenes WebP antes de enviar', async () => {
    const pngReal = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#ffffff' } }).png().toBuffer();
    (renderizarPaginasPDF as jest.Mock).mockResolvedValue([pngReal]);
    const pdfAntiguo = Buffer.from('%PDF-1.7 antiguo');
    const { client } = supabaseFalso({ 'emp/antiguo.pdf': pdfAntiguo });
    const fetchFalso = responder(201, { id: 'rt-2', resultado: 'creado' });
    const f = fila({
      escaneo: { id: 'esc-2', ruta_original: 'emp/antiguo.pdf', paginas: 1, enviado_por: null, estado: 'completo', creado_en: '' },
    });
    await enviarReporte(client, f, CFG, fetchFalso as any);
    const cuerpo = JSON.parse((fetchFalso.mock.calls[0] as any)[1].body);
    expect(cuerpo.escaneo.paginas).toBe(1);
    expect(cuerpo.escaneo.imagenes[0].tipo).toBe('image/webp');
  });

  it('una foto antigua en PNG se convierte a WebP antes de enviarla (RP-TECH no recibe PNG)', async () => {
    const pngFoto = await sharp({ create: { width: 30, height: 40, channels: 3, background: '#eeeeee' } }).png().toBuffer();
    const { client } = supabaseFalso({ 'emp/foto_orig.png': pngFoto });
    const fetchFalso = responder(201, { id: 'rt-3', resultado: 'creado' });
    const f = fila({
      escaneo: {
        id: 'esc-3',
        ruta_original: 'emp/foto_orig.png',
        paginas: 1,
        enviado_por: null,
        estado: 'completo',
        creado_en: '',
        metadatos: { rutas_paginas: ['emp/foto_orig.png'] },
      } as any,
    });
    await enviarReporte(client, f, CFG, fetchFalso as any);
    const cuerpo = JSON.parse((fetchFalso.mock.calls[0] as any)[1].body);
    const imagen = cuerpo.escaneo.imagenes[0];
    expect(imagen.tipo).toBe('image/webp');
    const bytes = Buffer.from(imagen.contenido_base64, 'base64');
    expect(bytes.subarray(8, 12).toString()).toBe('WEBP');
    expect(imagen.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  });

  it('si falta la columna rptech_id igual lo marca enviado (no queda "Por enviar")', async () => {
    const { client, updates } = supabaseFalso(WEBP_1, true);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await enviarReporte(client, fila(), CFG, responder(200, { id: 'rt-1' }) as any);
    expect(r.estado).toBe('importado');
    const u = updates.find((x) => x.tabla === 'reportes')!;
    expect(u.datos).toEqual(expect.objectContaining({ estado_reporte: 'aprobado_rptech', bloqueado: true }));
    expect(String(error.mock.calls[0][0])).toContain('20261116100000_envio_rptech.sql');
    error.mockRestore();
  });

  it('201 o 200: marca aprobado_rptech con el id de RP-TECH', async () => {
    for (const [status, ya] of [[201, false], [200, true]] as const) {
      const { client, updates } = supabaseFalso();
      const r = await enviarReporte(client, fila(), CFG, responder(status, { id: 'rt-1' }) as any);
      expect(r).toEqual({ estado: 'importado', rptechId: 'rt-1', yaExistia: ya });
      const u = updates.find((x) => x.tabla === 'reportes')!;
      expect(u.datos).toMatchObject({ estado_reporte: 'aprobado_rptech', bloqueado: true, rptech_id: 'rt-1', rptech_error: null });
      expect(updates.some((x) => x.tabla === 'escaneos' && x.datos.estado === 'completo')).toBe(true);
    }
  });

  it('409 y 422: queda observado con el motivo, sin marcar importado', async () => {
    const { client, updates } = supabaseFalso();
    const r = await enviarReporte(client, fila(), CFG,
      responder(422, { codigo: 'datos_invalidos', campos: { voltaje_ln: 'debe ser un número' } }) as any);
    expect(r.estado).toBe('observado');
    expect(updates[0].datos).toMatchObject({
      estado_reporte: 'observado',
      rptech_error: { codigo: 'datos_invalidos', detalle: { voltaje_ln: 'debe ser un número' } },
    });
    expect(updates.some((x) => x.datos.estado_reporte === 'aprobado_rptech')).toBe(false);
  });

  it('500 o sin conexión: no cambia el estado, queda para reintentar', async () => {
    const { client, updates } = supabaseFalso();
    const caido = jest.fn(async () => { throw new Error('ECONNRESET'); });
    const r = await enviarReporte(client, fila(), CFG, caido as any);
    expect(r.estado).toBe('reintentar');
    expect(updates[0].datos).not.toHaveProperty('estado_reporte');
    expect(updates[0].datos.rptech_error.codigo).toBe('reintentar');

    const r500 = await enviarReporte(client, fila(), CFG, responder(500, { codigo: 'error_interno' }) as any);
    expect(r500.estado).toBe('reintentar');
  });

  it('401: no toca el reporte (el problema es la clave)', async () => {
    const { client, updates } = supabaseFalso();
    const r = await enviarReporte(client, fila(), CFG, responder(401, { codigo: 'clave_invalida' }) as any);
    expect(r.estado).toBe('clave_invalida');
    expect(updates).toHaveLength(0);
  });

  it('sin escaneo legible: observado, sin llamar a RP-TECH', async () => {
    const { client, updates } = supabaseFalso(null);
    const fetchFalso = responder(201, { id: 'x' });
    const r = await enviarReporte(client, fila(), CFG, fetchFalso as any);
    expect(r.estado).toBe('observado');
    expect(fetchFalso).not.toHaveBeenCalled();
    expect(updates[0].datos.estado_reporte).toBe('observado');
  });

  it('solo se envían históricos revisados que aún no están en RP-TECH', () => {
    expect(listoParaEnviar(fila(), false)).toBe(true);
    expect(listoParaEnviar(fila(), true)).toBe(false);
    expect(listoParaEnviar(fila({ origen: 'sistema' }), false)).toBe(false);
    expect(listoParaEnviar(fila({ estado_reporte: 'aprobado_rptech' }), false)).toBe(false);
  });
});
