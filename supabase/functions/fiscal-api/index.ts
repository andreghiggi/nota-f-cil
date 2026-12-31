import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  handleNfseEmit,
  handleNfseConsultar,
  handleNfseCancelar,
  handleNfseDanfse,
  handleNfseXml,
  handleNfseStatus,
} from './nfse.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const FISCAL_API_BASE_URL = Deno.env.get('FISCAL_API_BASE_URL') || Deno.env.get('API2_PUBLIC_URL') || 'https://api2.agilizeerp.com.br';

/** Conferir deploy: GET .../fiscal-api?build=1 */
const FISCAL_API_BUILD_ID = '17jun26-cst51-full-dif-zero';

/**
 * Texto de "informacoes adicionais": aceita string ou objeto ({contribuinte, fisco, ...}).
 * Objeto vazio ou sem texto => '' (nunca "[object Object]" no XML e no DANFE).
 */
function textoInfAdicional(v: unknown, chaves: string[] = ['contribuinte', 'complementar', 'complementares', 'informacoes_complementares', 'inf_cpl', 'infCpl', 'texto', 'observacao', 'observacoes']): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object') {
    for (const k of chaves) {
      const x = (v as Record<string, unknown>)[k];
      if (typeof x === 'string' && x.trim() !== '') return x.trim();
    }
  }
  return '';
}

/** Avisa os webhooks que assinam o evento (se houver). Nunca derruba a emissao. */
async function notificarWebhookNfe(supabase: any, nfeId: string, evento: string): Promise<void> {
  try {
    await supabase.functions.invoke('send-webhook', { body: { nfe_id: nfeId, evento } });
  } catch (e) {
    console.warn(`[fiscal-api] webhook ${evento} falhou:`, (e as Error)?.message);
  }
}

function normalizeIbsCbsCst(raw: unknown): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (/^\d{3}$/.test(digits)) return digits;
  return '000';
}

/** Deriva tpNF (0=entrada, 1=saída) a partir do primeiro dígito do CFOP dos itens. */
function derivarTpNF(itens: Array<{ cfop?: string }>): { tpNF: number | null; cfops: string[]; erro?: string } {
  const cfops = itens.map((it) => String(it.cfop || '').trim()).filter(Boolean);
  if (cfops.length === 0) return { tpNF: null, cfops: [], erro: 'Nenhum CFOP encontrado nos itens' };

  const grupos = new Set<number>();
  for (const cfop of cfops) {
    const primeiro = cfop.charAt(0);
    if (['1', '2', '3'].includes(primeiro)) grupos.add(0);
    else if (['5', '6', '7'].includes(primeiro)) grupos.add(1);
    else grupos.add(-1);
  }

  if (grupos.has(-1)) {
    return { tpNF: null, cfops, erro: `CFOP inválido: ${cfops.find((c) => !/^[1-7]/.test(c))}` };
  }
  if (grupos.size > 1) {
    return { tpNF: null, cfops, erro: 'CFOPs de entrada e saída não podem ser misturados na mesma NF-e' };
  }

  const tpNF = grupos.has(0) ? 0 : 1;
  return { tpNF, cfops };
}

function normalizeCClassTrib(raw: unknown): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (/^\d{6}$/.test(digits) && !/^0+$/.test(digits)) return digits;
  return '000001';
}

/** Grupo UB (NT 2025.002) — estrutura compatível com NFePHP / api2 legado. */
function buildIbscbsBlock(item: Record<string, unknown>, valorTotal: number): Record<string, unknown> | null {
  const cstIbsCbs = item.cst_ibs_cbs || item.cst_cbs || item.cst_ibs;
  const aliqCbs = Number(item.aliquota_cbs || 0);
  const aliqIbsUf = Number(item.aliquota_ibs_uf ?? item.aliquota_ibs ?? 0);
  const aliqIbsMun = Number(item.aliquota_ibs_mun || 0);
  const vbcIbsCbs = Number(item.vbc_ibs_cbs ?? item.base_calculo_cbs ?? item.base_calculo_ibs ?? valorTotal ?? 0);
  if (!cstIbsCbs && aliqCbs <= 0 && aliqIbsUf <= 0 && aliqIbsMun <= 0) return null;

  const cst = normalizeIbsCbsCst(cstIbsCbs);
  const cClassTrib = normalizeCClassTrib(item.c_class_trib ?? item.cClassTrib);
  // Arredondamento half-up (igual ao round() do PHP); toFixed dava 0,01 para 0,015.
  const rnd2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
  const vbc = rnd2(vbcIbsCbs);
  const vIbsUf = rnd2(Number(item.valor_ibs_uf ?? (vbc * aliqIbsUf / 100)));
  const vIbsMun = rnd2(Number(item.valor_ibs_mun ?? (vbc * aliqIbsMun / 100)));
  const vCbs = rnd2(Number(item.valor_cbs ?? (vbc * aliqCbs / 100)));

  const gIBSUF: Record<string, unknown> = {
    vBC: vbc,
    pIBSUF: aliqIbsUf,
    vIBSUF: vIbsUf,
  };
  const gIBSMun: Record<string, unknown> = {
    vBC: vbc,
    pIBSMun: aliqIbsMun,
    vIBSMun: vIbsMun,
  };
  const gCBS: Record<string, unknown> = {
    vBC: vbc,
    pCBS: aliqCbs,
    vCBS: vCbs,
  };

  if (item.p_red_aliq_ibs_uf) {
    gIBSUF.gRed = { pRedAliq: item.p_red_aliq_ibs_uf, pAliqEfet: item.p_aliq_efet_ibs_uf || 0 };
  }
  if (item.valor_dif_ibs_uf) gIBSUF.gDif = { vDif: item.valor_dif_ibs_uf };
  if (item.valor_dev_trib_ibs_uf) gIBSUF.gDevTrib = { vDevTrib: item.valor_dev_trib_ibs_uf };

  if (item.p_red_aliq_ibs_mun) {
    gIBSMun.gRed = { pRedAliq: item.p_red_aliq_ibs_mun, pAliqEfet: item.p_aliq_efet_ibs_mun || 0 };
  }
  if (item.valor_dif_ibs_mun) gIBSMun.gDif = { vDif: item.valor_dif_ibs_mun };
  if (item.valor_dev_trib_ibs_mun) gIBSMun.gDevTrib = { vDevTrib: item.valor_dev_trib_ibs_mun };

  if (item.p_red_aliq_cbs) {
    gCBS.gRed = { pRedAliq: item.p_red_aliq_cbs, pAliqEfet: item.p_aliq_efet_cbs || 0 };
  }
  if (item.valor_dif_cbs) gCBS.gDif = { vDif: item.valor_dif_cbs };
  if (item.valor_dev_trib_cbs) gCBS.gDevTrib = { vDevTrib: item.valor_dev_trib_cbs };

  return {
    CST: cst,
    cClassTrib,
    vBC: vbc,
    ...(item.ind_doacao != null ? { indDoacao: item.ind_doacao } : {}),
    gIBSUF,
    gIBSMun,
    gCBS,
  };
}

function itemTemReformaTributaria(item: Record<string, unknown>): boolean {
  return Boolean(
    item.cst_ibs_cbs || item.cst_cbs || item.cst_ibs
    || Number(item.aliquota_cbs || 0) > 0
    || Number(item.aliquota_ibs_uf ?? item.aliquota_ibs ?? 0) > 0
    || Number(item.aliquota_ibs_mun || 0) > 0,
  );
}

function temReformaNfeFromPayload(payloadEntrada: Record<string, unknown>): boolean {
  const raw = payloadEntrada.itens;
  const lista: Record<string, unknown>[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? Object.values(raw as Record<string, unknown>)
      : [];
  return lista.some((it) => itemTemReformaTributaria(it));
}

/** GTIN: aceita cean, ean_gtin, gtin, ean, codigo_barras (nesta ordem); só GTIN-8/12/13/14 com DV correto. */
function gtinValido(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!/^\d+$/.test(s) || ![8, 12, 13, 14].includes(s.length) || /^(\d)\1+$/.test(s)) return null;
  const d = s.split('').map(Number);
  const dv = d.pop()!;
  let soma = 0;
  d.reverse().forEach((n, i) => { soma += n * (i % 2 === 0 ? 3 : 1); });
  return (10 - (soma % 10)) % 10 === dv ? s : null;
}
function resolverGtin(fontes: Array<Record<string, any> | null | undefined>): { cean: string | null; cean_trib: string | null } {
  const pick = (campos: string[]) => {
    for (const c of campos) for (const f of fontes) { const g = gtinValido(f?.[c]); if (g) return g; }
    return null;
  };
  const cean = pick(['cean', 'ean_gtin', 'gtin', 'ean', 'codigo_barras']);
  const cean_trib = pick(['cean_trib', 'gtin_tributavel']) || cean;
  return { cean, cean_trib };
}

/** Mescla item do banco com payload_entrada (emit-smart envia cst_cbs / aliquota_ibs). */
function mergeItemComPayloadEntrada(
  dbItem: Record<string, unknown>,
  payloadEntrada: Record<string, unknown> | null | undefined,
  numeroItem: number,
): Record<string, unknown> {
  const raw = payloadEntrada?.itens;
  const lista: Record<string, unknown>[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? Object.values(raw as Record<string, unknown>)
      : [];

  const codDb = String(dbItem.codigo_produto ?? dbItem.codigo ?? '').trim();
  const ent = lista.find((x, i) => {
    const cod = String(x.codigo ?? x.cProd ?? x.codigo_produto ?? '').trim();
    return (cod && cod === codDb) || i + 1 === numeroItem;
  }) || {};

  const merged: Record<string, unknown> = { ...ent, ...dbItem };
  // GTIN: nfe_itens pode vir nulo; considera banco e payload_entrada
  { const g = resolverGtin([dbItem as any, ent as any]); merged.cean = g.cean; merged.cean_trib = g.cean_trib; }

  if (!merged.cst_ibs_cbs && (ent.cst_cbs || ent.cst_ibs)) {
    merged.cst_ibs_cbs = ent.cst_cbs || ent.cst_ibs;
  }
  if (!(Number(merged.aliquota_cbs) > 0) && Number(ent.aliquota_cbs) > 0) {
    merged.aliquota_cbs = ent.aliquota_cbs;
  }
  const aliqIbsEnt = Number(ent.aliquota_ibs_uf ?? ent.aliquota_ibs ?? 0);
  if (!(Number(merged.aliquota_ibs_uf ?? merged.aliquota_ibs) > 0) && aliqIbsEnt > 0) {
    merged.aliquota_ibs_uf = aliqIbsEnt;
  }
  if (!(Number(merged.vbc_ibs_cbs) > 0)) {
    const vbc = Number(
      ent.vbc_ibs_cbs ?? ent.base_calculo_cbs ?? ent.base_calculo_ibs ?? merged.valor_total ?? 0,
    );
    if (vbc > 0) merged.vbc_ibs_cbs = vbc;
  }

  return merged;
}

function shouldZeroCst51(item: Record<string, unknown>): boolean {
  return String(item.cst_icms || '') === '51' && Number(item.p_diferimento ?? item.pDif ?? 0) >= 100;
}

function zeroCst51Icms(item: Record<string, unknown>): void {
  item.base_calculo_icms = 0;
  item.vBC = 0;
  item.vBC_icms = 0;
  item.aliquota_icms = 0;
  item.pICMS = 0;
  item.valor_icms = 0;
  item.vICMS = 0;
  item.valor_icms_op = 0;
  item.vICMSOp = 0;
  item.valor_icms_dif = 0;
  item.vICMSDif = 0;
}

function isCsosnSemBaseIcms(item: Record<string, unknown>): boolean {
  return ['102', '103', '300', '400'].includes(String(item.csosn || item.CSOSN || '').replace(/\D/g, ''));
}

function zeroIcmsSimplesSemPermissaoCredito(item: Record<string, unknown>): void {
  item.base_calculo_icms = 0;
  item.vBC = 0;
  item.vBC_icms = 0;
  item.aliquota_icms = 0;
  item.pICMS = 0;
  item.valor_icms = 0;
  item.vICMS = 0;
  item.valor_cred_icms_sn = 0;
  item.vCredICMSSN = 0;
  item.p_cred_sn = 0;
  item.pCredSN = 0;
}

function aplicarCamposReformaApi2(itemData: Record<string, unknown>, item: Record<string, unknown>): void {
  const cst = String(item.cst_ibs_cbs ?? item.cst_cbs ?? item.cst_ibs ?? '').trim();
  const aliqCbs = Number(item.aliquota_cbs ?? 0);
  const aliqIbsUf = Number(item.aliquota_ibs_uf ?? item.aliquota_ibs ?? 0);
  const aliqIbsMun = Number(item.aliquota_ibs_mun ?? 0);
  if (!cst && aliqCbs <= 0 && aliqIbsUf <= 0 && aliqIbsMun <= 0) return;

  const cstNorm = normalizeIbsCbsCst(cst);
  itemData.cst_ibs_cbs = cstNorm;
  itemData.cst_cbs = cstNorm;
  itemData.cst_ibs = cstNorm;
  itemData.c_class_trib = normalizeCClassTrib(item.c_class_trib ?? item.cClassTrib);
  itemData.cClassTrib = itemData.c_class_trib;
  itemData.aliquota_cbs = aliqCbs;
  itemData.aliquota_ibs_uf = aliqIbsUf;
  itemData.aliquota_ibs = aliqIbsUf;
  itemData.aliquota_ibs_mun = aliqIbsMun;
  itemData.vbc_ibs_cbs = Number(
    item.vbc_ibs_cbs ?? item.base_calculo_cbs ?? item.base_calculo_ibs ?? item.valor_total ?? 0,
  );
  itemData.base_calculo_cbs = itemData.vbc_ibs_cbs;
  itemData.base_calculo_ibs = itemData.vbc_ibs_cbs;
}

function xmlAutorizadoTemIbscbs(xmlRaw: string): boolean {
  const xml = xmlRaw.trim();
  if (!xml) return false;
  return /<IBSCBS[\s>]/i.test(xml) || /<gIBSCBS[\s>]/i.test(xml);
}

function xmlContemNfeCompleta(xmlRaw: string): boolean {
  const xml = normalizeFiscalXml(xmlRaw || '');
  if (!xml) return false;
  return /<nfeProc[\s>]|<procNFe[\s>]|<NFe[\s>]/i.test(xml) && /<infNFe[\s>]/i.test(xml);
}

function extractChaveNfeFromXml(xmlRaw: string): string {
  const xml = (xmlRaw || '').trim();
  if (!xml) return '';
  let decoded = xml;
  if (!decoded.startsWith('<')) {
    try {
      const bin = atob(decoded.replace(/\s+/g, ''));
      if (bin.includes('<')) decoded = bin;
    } catch { /* keep */ }
  }
  const mId = decoded.match(/Id="NFe(\d{44})"/i);
  if (mId) return mId[1];
  const mCh = decoded.match(/<chNFe>(\d{44})<\/chNFe>/i);
  if (mCh) return mCh[1];
  return '';
}

function extractChaveNfeFromSefazMessage(raw: any): string {
  const parts: string[] = [];
  const push = (v: any) => {
    if (v == null) return;
    if (typeof v === 'string' || typeof v === 'number') parts.push(String(v));
    else if (typeof v === 'object') {
      for (const key of ['erro', 'error', 'xMotivo', 'motivo', 'message', 'mensagem', 'chave', 'chave_acesso', 'chNFe', 'chave_nfe']) {
        if (v[key] != null) parts.push(String(v[key]));
      }
      try { parts.push(JSON.stringify(v)); } catch {}
    }
  };
  push(raw);
  for (const text of parts) {
    const matches = text.match(/\d{44}/g);
    if (matches?.length) return matches[matches.length - 1];
  }
  return '';
}

/**
 * Confere se uma chave de 44 dígitos pertence à nota: CNPJ/CPF do emitente,
 * modelo, série e número. Evita adotar chave de NF-e referenciada (refNFe)
 * de outra empresa encontrada no payload/resposta.
 */
function chavePertenceANota(
  chaveRaw: string,
  opts: { cpfCnpj?: string | null; numero?: string | number | null; serie?: string | number | null; modelo?: string | number | null },
): boolean {
  const chave = String(chaveRaw || '').replace(/\D/g, '');
  if (chave.length !== 44) return false;
  const doc = String(opts.cpfCnpj || '').replace(/\D/g, '');
  if (doc && chave.substring(6, 20) !== doc.padStart(14, '0')) return false;
  if (opts.modelo != null && String(opts.modelo) !== '' && chave.substring(20, 22) !== String(opts.modelo).padStart(2, '0')) return false;
  if (opts.serie != null && String(opts.serie) !== '' && parseInt(chave.substring(22, 25), 10) !== parseInt(String(opts.serie), 10)) return false;
  if (opts.numero != null && String(opts.numero) !== '' && parseInt(chave.substring(25, 34), 10) !== parseInt(String(opts.numero), 10)) return false;
  return true;
}

// ============================================================================
// DUPLICIDADE (539): cNF determinístico + montagem de chave + recuperação
// ============================================================================

const UF_CODIGO: Record<string, string> = {
  RO: '11', AC: '12', AM: '13', RR: '14', PA: '15', AP: '16', TO: '17',
  MA: '21', PI: '22', CE: '23', RN: '24', PB: '25', PE: '26', AL: '27', SE: '28', BA: '29',
  MG: '31', ES: '32', RJ: '33', SP: '35',
  PR: '41', SC: '42', RS: '43',
  MS: '50', MT: '51', GO: '52', DF: '53',
};

/**
 * cNF estável derivado do id do documento (+ número/série).
 * Garante que retransmissões gerem XML idêntico → evita 539 "digest diferentes".
 */
// IE do emitente: preserva ISENTO (o replace de nao-digitos zerava e gerava XML invalido); demais casos so digitos
function ieEmitenteFiscal(v: unknown): string {
  const t = String(v ?? '').trim().toUpperCase();
  if (t === 'ISENTO') return 'ISENTO';
  return t.replace(/\D/g, '');
}

function cNFDeterministico(id: string, numero: string | number, serie: string | number): string {
  const base = `${id}|${String(numero)}|${String(serie)}`;
  let h1 = 2166136261;
  let h2 = 5381;
  for (let i = 0; i < base.length; i++) {
    const c = base.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = ((h2 * 33) ^ c) >>> 0;
  }
  const num = (h1 ^ h2) >>> 0;
  let cnf = String(num % 100000000).padStart(8, '0');
  // cNF não pode ser igual ao nNF (rejeição 539 em algumas UFs) nem só zeros
  const nNF = String(parseInt(String(numero), 10) || 0).padStart(8, '0');
  if (cnf === nNF || cnf === '00000000') cnf = String((num % 99999998) + 1).padStart(8, '0');
  return cnf;
}

function digitoVerificadorChave(chave43: string): string {
  const pesos = [2, 3, 4, 5, 6, 7, 8, 9];
  let soma = 0;
  let p = 0;
  for (let i = chave43.length - 1; i >= 0; i--) {
    soma += Number(chave43[i]) * pesos[p % 8];
    p++;
  }
  const resto = soma % 11;
  const dv = 11 - resto;
  return String(dv >= 10 ? 0 : dv);
}

/** Monta a chave de acesso de 44 dígitos localmente (necessário p/ consultar após 539). */
function montarChaveAcesso(params: {
  uf: string;
  dataEmissao: string | Date;
  cpfCnpj: string;
  modelo: '55' | '65';
  serie: string | number;
  numero: string | number;
  tpEmis: number;
  cNF: string;
}): string {
  const cUF = UF_CODIGO[String(params.uf || '').toUpperCase()];
  if (!cUF) return '';
  const doc = String(params.cpfCnpj || '').replace(/\D/g, '').padStart(14, '0');
  if (doc.replace(/0/g, '') === '') return '';
  const d = new Date(params.dataEmissao);
  if (isNaN(d.getTime())) return '';
  // Data de emissão em horário de Brasília (AAMM)
  const dBr = new Date(d.getTime() - 3 * 60 * 60 * 1000);
  const aamm = `${String(dBr.getUTCFullYear()).slice(2)}${String(dBr.getUTCMonth() + 1).padStart(2, '0')}`;
  const serie = String(parseInt(String(params.serie), 10) || 0).padStart(3, '0');
  const numero = String(parseInt(String(params.numero), 10) || 0).padStart(9, '0');
  const cNF = String(params.cNF || '').replace(/\D/g, '').padStart(8, '0');
  const base = `${cUF}${aamm}${doc}${params.modelo}${serie}${numero}${String(params.tpEmis || 1)}${cNF}`;
  if (base.length !== 43) return '';
  return base + digitoVerificadorChave(base);
}

function respostaIndicaDuplicidade(raw: any): boolean {
  let txt = '';
  try { txt = typeof raw === 'string' ? raw : JSON.stringify(raw || {}); } catch { txt = String(raw); }
  const lower = txt.toLowerCase();
  return /\b539\b/.test(txt) || /duplicidade/.test(lower) || /duplicada/.test(lower) || /digest s[aã]o diferentes/.test(lower);
}

function respostaIndicaSefazIndisponivel(raw: any): boolean {
  let txt = '';
  try { txt = typeof raw === 'string' ? raw : JSON.stringify(raw || {}); } catch { txt = String(raw); }
  const lower = txt.toLowerCase();
  if (/\b(108|109)\b/.test(txt) && /(paralis|indispon)/.test(lower)) return true;
  return /timed out|timeout|connection reset|recv failure|could not resolve|empty reply|failed to fetch|ssl connect|502 bad gateway|503 service/.test(lower);
}

/**
 * Após rejeição 539 (duplicidade), consulta a chave na SEFAZ. Se a nota já está
 * autorizada, grava chave/protocolo/XML e devolve o updateData para persistir.
 * Retorna null quando a SEFAZ não confirma autorização.
 */
async function recuperarDuplicidade539(opts: {
  empresaApiKey: string;
  uf: string;
  cpfCnpj: string;
  modelo: '55' | '65';
  numero: string | number;
  serie: string | number;
  dataEmissao: string;
  tpEmis?: number;
  cNF: string;
  chaveConhecida?: string;
  respostaErro?: any;
  label: string;
}): Promise<{ updateData: any; chave: string; consultData: any } | null> {
  const candidatas: string[] = [];
  // A chave do próprio documento tem prioridade: na prática é ela que costuma
  // estar autorizada na SEFAZ (a chave citada na mensagem é a da outra tentativa).
  const chaveConhecida = String(opts.chaveConhecida || '').replace(/\D/g, '');
  if (chaveConhecida.length === 44) candidatas.push(chaveConhecida);
  const chaveCalc = montarChaveAcesso({
    uf: opts.uf,
    dataEmissao: opts.dataEmissao,
    cpfCnpj: opts.cpfCnpj,
    modelo: opts.modelo,
    serie: opts.serie,
    numero: opts.numero,
    tpEmis: opts.tpEmis || 1,
    cNF: opts.cNF,
  });
  if (chaveCalc) candidatas.push(chaveCalc);
  const chaveMsg = extractChaveNfeFromSefazMessage(opts.respostaErro);
  const donoNota = { cpfCnpj: opts.cpfCnpj, numero: opts.numero, serie: opts.serie, modelo: opts.modelo };
  if (chaveMsg.length === 44 && chavePertenceANota(chaveMsg, donoNota)) candidatas.push(chaveMsg);

  const unicas = [...new Set(candidatas)];
  const consultUrl = `${FISCAL_API_BASE_URL}/nfe/consulta-chave?api_key=${encodeURIComponent(opts.empresaApiKey)}`;

  for (const chave of unicas) {
    try {
      const { response, data } = await postWithRetry(consultUrl, {
        chave,
        modelo: opts.modelo,
        mod: opts.modelo,
        numero: opts.numero,
        serie: opts.serie,
        dhEmi: opts.dataEmissao,
        cNF: opts.cNF,
      }, { maxAttempts: 3, label: `${opts.label} recuperar539` });

      const cStat = String(data?.cStat || data?.codigo_retorno || '');
      const status = String(data?.status || '');
      if (response.ok && (cStat === '100' || cStat === '150' || status === 'autorizada')) {
        const updateData = buildNfUpdateData({ ...data, status: 'autorizada' });
        updateData.status = 'autorizada';
        // A chave/protocolo do infProt retornado pela SEFAZ mandam sobre a consultada
        const chaveProt = String(data?.chave_acesso || data?.chave || '').replace(/\D/g, '');
        updateData.chave_acesso = chaveProt.length === 44 ? chaveProt : (updateData.chave_acesso || chave);
        if (!chavePertenceANota(String(updateData.chave_acesso), donoNota)) {
          console.warn(`⛔ ${opts.label}: chave ${updateData.chave_acesso} autorizada é de outra nota — ignorada`);
          continue;
        }
        if (!updateData.protocolo && data?.protocolo) updateData.protocolo = String(data.protocolo);
        if (!updateData.data_autorizacao && data?.data_autorizacao) updateData.data_autorizacao = data.data_autorizacao;
        updateData.codigo_retorno = cStat || '100';
        updateData.erro_processamento = null;
        if (updateData.xml_retorno && !xmlContemNfeCompleta(updateData.xml_retorno)) delete updateData.xml_retorno;
        console.log(`♻️ ${opts.label}: 539 recuperado — chave ${updateData.chave_acesso} autorizada na SEFAZ`);
        return { updateData, chave: String(updateData.chave_acesso), consultData: data };
      }

      console.log(`🔎 ${opts.label}: chave ${chave} não autorizada (cStat=${cStat || 'n/d'})`);
    } catch (e) {
      console.error(`⚠️ ${opts.label}: falha ao consultar chave ${chave}:`, (e as Error)?.message);
    }
  }
  return null;
}

/** Devolve o número ao pool de reuso para não abrir buraco na numeração. */
async function devolverNumeroAoPool(
  supabase: ReturnType<typeof createClient>,
  empresaId: string,
  tipo: 'nfe' | 'nfce' | 'mdfe',
  serie: string | number,
  numero: string | number,
  motivo: string,
  origemId: string,
): Promise<void> {
  try {
    const n = parseInt(String(numero), 10);
    if (!n || n <= 0) return;
    await supabase.from('series_numeros_liberados').insert({
      empresa_id: empresaId,
      tipo,
      serie: String(serie),
      numero: n,
      motivo: String(motivo).substring(0, 200),
      origem_id: origemId,
    });
  } catch (e) {
    // conflito (já liberado) é esperado — ignorar
    console.log(`ℹ️ Numero ${numero} série ${serie} (${tipo}) não devolvido ao pool: ${(e as Error)?.message}`);
  }
}

async function resolverDuplicatasNfeInternas(
  supabase: ReturnType<typeof createClient>,
  empresaId: string,
  nfeId: string,
  numero: string | number,
  serie: string | number,
  statusAutorizado: string,
): Promise<number> {
  if (statusAutorizado !== 'autorizada') return 0;
  const { data: dupes } = await supabase
    .from('nfe')
    .select('id, status')
    .eq('empresa_id', empresaId)
    .eq('numero', numero)
    .eq('serie', serie)
    .neq('id', nfeId);
  let n = 0;
  for (const row of dupes || []) {
    if (!['processando', 'pendente', 'rejeitada', 'erro', 'enviada'].includes(String(row.status || ''))) continue;
    await supabase.from('nfe').update({
      status: 'rejeitada',
      motivo_retorno: `Duplicata interna — NF-e autorizada na SEFAZ (registro ${nfeId})`,
      erro_processamento: 'duplicata_interna',
      processado_em: new Date().toISOString(),
    }).eq('id', row.id);
    n += 1;
  }
  return n;
}

// ============================================================================
// SHARED HELPERS
// ============================================================================

/**
 * POST com retry automático para falhas transitórias da SEFAZ
 * (Connection reset by peer, timeouts, 5xx). Usado em emissão, cancelamento e CC-e.
 */
async function postWithRetry(
  url: string,
  payload: any,
  opts: { maxAttempts?: number; label?: string; headers?: Record<string, string> } = {}
): Promise<{ response: Response; text: string; data: any }> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const label = opts.label ?? 'request';
  let lastErr: any = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const tReq = Date.now();
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
        body: JSON.stringify(payload),
      });
      const text = await response.text();
      let data: any;
      try { data = JSON.parse(text); } catch { data = { raw: text }; }

      const errStr = (data?.erro || data?.error || text || '').toString().toLowerCase();
      const transient =
        errStr.includes('connection reset by peer') ||
        errStr.includes('recv failure') ||
        errStr.includes('timeout') ||
        errStr.includes('timed out') ||
        errStr.includes('resolving timed out') ||
        errStr.includes('could not resolve host') ||
        errStr.includes('ssl connect') ||
        errStr.includes('empty reply from server') ||
        (response.status >= 502 && response.status <= 504);

      if (transient && attempt < maxAttempts) {
        const wait = 1500 * attempt;
        console.log(`⚠️ ${label} attempt ${attempt} transient (${response.status}): ${errStr.substring(0, 120)} — retrying in ${wait}ms`);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }

      // Instrumentação de fases: total observado aqui vs. tempo gasto dentro da API2
      // (header X-Perf-Total-Ms). A diferença é rede/TLS entre edge function e VPS.
      const totalMs = Date.now() - tReq;
      const api2Ms = Number(response.headers.get('x-perf-total-ms') || 0) || null;
      const marks = response.headers.get('x-perf-marks');
      console.log(
        `⏱️ ${label} attempt ${attempt}: ${totalMs}ms (HTTP ${response.status})` +
        (api2Ms !== null ? ` | api2=${api2Ms}ms rede=${Math.max(0, totalMs - api2Ms)}ms` : '') +
        (marks ? ` | fases: ${marks}` : '')
      );
      return { response, text, data };
    } catch (err: any) {
      lastErr = err;
      const msg = (err?.message || '').toLowerCase();
      const transient = msg.includes('connection reset') || msg.includes('timeout') || msg.includes('network');
      if (transient && attempt < maxAttempts) {
        const wait = 800 * attempt;
        console.log(`⚠️ ${label} attempt ${attempt} threw (${msg}) — retrying in ${wait}ms`);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error(`${label}: max attempts exceeded`);
}

/**
 * Converte a mensagem crua da SEFAZ (ou do PHP sped-nfe) em texto amigável e
 * acionável para o usuário final. Cobre os principais cStat de rejeição de
 * autorização, cancelamento, CC-e e inutilização. Devolve a própria mensagem
 * caso não haja regra específica.
 */
function friendlySefazError(raw: any, ctx?: { acao?: 'emitir' | 'cancelar' | 'cce' | 'inutilizar' | 'consultar' | 'mdfe'; serie?: number | string; numero?: number | string; faixa?: string }): string {
  let msg = '';
  if (raw == null) msg = '';
  else if (typeof raw === 'string') msg = raw;
  else if (typeof raw === 'object') {
    msg = String(
      raw.erro || raw.error || raw.mensagem || raw.message ||
      raw.xMotivo || raw.motivo || raw.details?.erro || raw.details?.error || ''
    );
    // sped-nfe costuma aninhar em retorno
    if (!msg && raw.retorno) {
      msg = String(raw.retorno.xMotivo || raw.retorno.motivo || raw.retorno.erro || '');
    }
  }
  msg = msg.trim();
  const lower = msg.toLowerCase();
  const codeMatch = msg.match(/\[?(\d{3})\]?\s*Rejei/i) || msg.match(/cStat[:\s=]+(\d{3})/i);
  const code = codeMatch?.[1];
  const faixa = ctx?.faixa || (ctx?.numero != null ? String(ctx.numero) : '');
  const serieTxt = ctx?.serie != null ? ` (série ${ctx.serie})` : '';

  // ===== Inutilização =====
  if (ctx?.acao === 'inutilizar') {
    if (code === '241' || /j[áa]\s+foi\s+utilizad/.test(lower))
      return `Número ${faixa}${serieTxt} já foi transmitido à SEFAZ e não pode ser inutilizado. Use Cancelamento de NF-e.`;
    if (code === '242' || /j[áa]\s+(consta|est[aá])\s+inutilizad/.test(lower))
      return `Faixa ${faixa}${serieTxt} já consta como inutilizada na SEFAZ.`;
    if (code === '243' || /justificativ/.test(lower))
      return `Justificativa inválida segundo a SEFAZ. Texto deve ter 15–255 caracteres, sem caracteres especiais.`;
    if (code === '244' || /faixa.*inv[aá]lid/.test(lower))
      return `Faixa de numeração inválida (${faixa}).`;
  }

  // ===== Cancelamento =====
  if (ctx?.acao === 'cancelar') {
    if (code === '501' || /prazo.*cancelamento.*excedido/.test(lower))
      return `Prazo legal para cancelamento excedido (24h após autorização). Considere emitir uma NF-e de devolução.`;
    if (code === '218' || /j[áa]\s+est[aá]\s+cancelad/.test(lower))
      return `NF-e já está cancelada na SEFAZ.`;
    if (code === '217' || /n[aã]o\s+consta.*base/.test(lower))
      return `NF-e não consta na base da SEFAZ — verifique a chave de acesso e o ambiente.`;
    if (code === '233' || /chave.*duplicad/.test(lower))
      return `Chave de acesso duplicada ou inválida.`;
  }

  // ===== CC-e =====
  if (ctx?.acao === 'cce') {
    if (code === '573' || /duplicidade.*evento/.test(lower))
      return `Esta sequência de CC-e já foi registrada. Use a próxima sequência.`;
    if (code === '494' || /correc[aã]o.*item.*tributo|valor|quantidade|preco/.test(lower))
      return `CC-e não pode alterar valores, quantidades ou dados que afetem o cálculo do imposto.`;
    if (code === '478' || /sequenc/.test(lower))
      return `Sequência de CC-e inválida (use 1 a 20, em ordem).`;
  }

  // ===== Emissão =====
  if (ctx?.acao === 'emitir') {
    if (code === '539' || /duplicidade.*nf-?e|chave.*nf-?e\s+existente/.test(lower))
      return `Esta NF-e já foi transmitida (chave duplicada na SEFAZ).`;
    if (code === '108' || code === '109' || /sefaz.*paralis|servi[çc]o.*indispon/.test(lower))
      return `SEFAZ paralisada/indisponível no momento. Tente novamente em alguns minutos ou use contingência.`;
  }

  // ===== Falhas de conectividade genéricas =====
  if (/connection reset|recv failure|timed out|timeout|could not resolve/.test(lower))
    return `Falha de conexão com a SEFAZ. Tente novamente em instantes.`;
  if (/certificad/.test(lower) && /(vencid|expirad|invalid|senh)/.test(lower))
    return `Problema com o certificado digital (vencido, inválido ou senha incorreta). Reenvie o PFX em Certificados.`;

  return msg || 'Erro desconhecido retornado pela SEFAZ.';
}

/**
 * Resposta de erro padronizada (status 200 + success:false) para que o
 * supabase-js do frontend não dispare "Edge Function returned non-2xx" e
 * o toast consiga ler `data.error`.
 */
function errorResponse(message: string, opts: { details?: any; httpStatus?: number; sefaz?: string } = {}) {
  const body: any = { success: false, error: message };
  if (opts.sefaz) body.sefaz = opts.sefaz;
  if (opts.details !== undefined) body.details = opts.details;
  return new Response(JSON.stringify(body), {
    status: opts.httpStatus ?? 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

/** Formata um Date como ISO com offset -03:00 (America/Sao_Paulo). */
function isoSaoPauloFiscal(d: Date): string {
  const local = new Date(d.getTime() - 3 * 60 * 60 * 1000);
  return `${local.toISOString().slice(0, 19)}-03:00`;
}

/**
 * Converte data informada para ISO 8601 com offset -03:00 (America/Sao_Paulo).
 * Data-only de hoje (ou futura) e qualquer instante futuro são limitados ao
 * momento atual — evita a rejeição 703 (emissão posterior ao recebimento).
 */
function toSaoPauloIsoFiscal(value: unknown): string | null {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;

  const agora = new Date();
  const limite = new Date(agora.getTime() - 60 * 1000);

  let iso: string | null = null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const hojeSP = isoSaoPauloFiscal(agora).slice(0, 10);
    iso = raw >= hojeSP ? isoSaoPauloFiscal(limite) : `${raw}T12:00:00-03:00`;
  } else {
    const semOffset = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?$/);
    if (semOffset) {
      iso = `${semOffset[1]}T${semOffset[2]}${semOffset[3] || ':00'}-03:00`;
    } else {
      const d = new Date(raw);
      if (isNaN(d.getTime())) return null;
      iso = isoSaoPauloFiscal(d);
    }
  }

  const parsed = new Date(iso);
  if (!isNaN(parsed.getTime()) && parsed.getTime() > agora.getTime()) {
    iso = isoSaoPauloFiscal(limite);
  }
  return iso;
}


/** Extrai dhEmi/dhSaiEnt explicitamente informados no payload_entrada do cliente. */
function extrairDatasClienteFiscal(payload: any): { dhEmi: string | null; dhSaiEnt: string | null } {
  const p = (payload || {}) as Record<string, any>;
  const ide = { ...(p.extras?.ide || {}), ...(p.ide || {}) } as Record<string, any>;
  return {
    dhEmi: toSaoPauloIsoFiscal(
      p.dhEmi ?? p.dh_emi ?? p.data_hora_emissao ?? ide.dhEmi ?? ide.dh_emi ?? ide.d_emi ?? p.data_emissao ?? p.dEmi,
    ),
    dhSaiEnt: toSaoPauloIsoFiscal(
      p.dhSaiEnt ?? p.dh_sai_ent ?? ide.dhSaiEnt ?? ide.dh_sai_ent ?? p.data_saida ?? p.dSaiEnt,
    ),
  };
}



/**
 * Normaliza o conteúdo XML salvo em xml_retorno/xml_envio. Aceita:
 *  - string XML pura
 *  - JSON com {xml|xml_retorno|procNFe|nfeProc}
 *  - Base64 com XML dentro
 *  - HTML-encoded (&lt;)
 * Retorna XML cru pronto para o sped-da, ou string vazia.
 */
function normalizeXmlForDanfe(raw: any): string {
  if (!raw) return '';
  let xml = '';
  if (typeof raw === 'string') {
    xml = raw.trim();
  } else if (typeof raw === 'object') {
    xml = String(raw.xml || raw.xml_retorno || raw.procNFe || raw.nfeProc || raw.NFe || '').trim();
  }
  if (!xml) return '';

  if (xml.startsWith('{') || xml.startsWith('[')) {
    try {
      const parsed = JSON.parse(xml);
      xml = String(parsed.xml || parsed.xml_retorno || parsed.procNFe || parsed.nfeProc || parsed.NFe || '').trim();
    } catch { /* mantém */ }
  }

  if (xml.includes('&lt;') && !xml.includes('<NFe') && !xml.includes('<procNFe')) {
    xml = xml
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }

  // Aceita data-URI (data:application/xml;base64,XXXX ou data:text/xml,<xml>)
  if (/^data:[^;,]+(;[^,]+)?,/i.test(xml)) {
    const commaIdx = xml.indexOf(',');
    const meta = xml.slice(0, commaIdx).toLowerCase();
    const payload = xml.slice(commaIdx + 1);
    if (meta.includes(';base64')) {
      try {
        const bin = atob(payload.replace(/\s+/g, ''));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        xml = new TextDecoder('utf-8').decode(bytes).trim();
      } catch { /* keep */ }
    } else {
      try { xml = decodeURIComponent(payload).trim(); } catch { xml = payload.trim(); }
    }
  }

  const compact = xml.replace(/\s+/g, '');
  if (!xml.startsWith('<') && /^[A-Za-z0-9+/=]+$/.test(compact) && compact.length > 40) {
    try {
      const bin = atob(compact);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      xml = new TextDecoder('utf-8').decode(bytes).trim();
    } catch { return ''; }
  }

  const start = xml.search(/<\?xml|<nfeProc|<procNFe|<NFe/i);
  if (start > 0) xml = xml.slice(start);
  return xml.replace(/^\uFEFF/, '').trim();
}

function extractXmlProductNames(raw: any): string[] {
  const xml = normalizeXmlForDanfe(raw);
  if (!xml) return [];
  return [...xml.matchAll(/<xProd>([^<]*)<\/xProd>/gi)].map((m) => m[1].trim());
}

/**
 * Load certificate (PFX) from Supabase Storage and return base64 + decoded password.
 * Returns null if no certificate is configured.
 */
async function loadCertificate(supabase: any, empresaId: string): Promise<{ base64: string; senha: string } | null> {
  const { data: cert } = await supabase
    .from('certificados_digitais')
    .select('arquivo_path, senha_hash')
    .eq('empresa_id', empresaId)
    .maybeSingle();

  if (!cert?.arquivo_path) return null;

  const { data: fileData, error: fileError } = await supabase.storage
    .from('certificados')
    .download(cert.arquivo_path);

  if (fileError || !fileData) {
    console.warn(`⚠️ Could not download certificate for ${empresaId}: ${fileError?.message}`);
    return null;
  }

  const bytes = new Uint8Array(await fileData.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);

  return {
    base64: btoa(binary),
    senha: cert.senha_hash ? atob(cert.senha_hash) : '',
  };
}

/**
 * Build the registration payload for the PHP fiscal API.
 * This is the single source of truth — always built from Supabase data.
 */
function buildRegisterPayload(empresa: any, apiKey: string, certificate: { base64: string; senha: string } | null) {
  const crtMap: Record<string, number> = {
    'simples_nacional': 1,
    'mei': 4,
    'lucro_presumido': 3,
    'lucro_real': 3,
  };

  const isPF = empresa.tipo_pessoa === 'PF';
  const cnpjClean = isPF
    ? (empresa.cpf || '').replace(/\D/g, '').padStart(14, '0')
    : (empresa.cnpj || '').replace(/\D/g, '');

  return {
    api_key: apiKey,
    tipo_pessoa: isPF ? 'PF' : 'PJ',
    razao_social: empresa.razao_social,
    nome_fantasia: empresa.nome_fantasia || empresa.razao_social,
    tpAmb: empresa.ambiente === 'producao' ? 1 : 2,
    siglaUF: empresa.uf,
    CSC: empresa.csc_token || '',
    CSCid: empresa.csc_id || '',
    cnpj: cnpjClean,
    cpf: isPF ? (empresa.cpf || '').replace(/\D/g, '') : '',
    certificado_base64: certificate?.base64 || '',
    senha_certificado: certificate?.senha || '',
    ie: ieEmitenteFiscal(empresa.inscricao_estadual),
    crt: crtMap[empresa.regime_tributario] || 1,
    cnae: empresa.cnae_principal || '',
    logradouro: empresa.logradouro || '',
    numero: empresa.numero || '',
    bairro: empresa.bairro || '',
    cMun: empresa.codigo_municipio || '',
    xMun: empresa.municipio,
    codigo_municipio: empresa.codigo_municipio || '',
    municipio: empresa.municipio,
    uf: empresa.uf,
    cep: (empresa.cep || '').replace(/\D/g, ''),
    // Nested structures for backward compatibility
    sped_config: {
      tpAmb: empresa.ambiente === 'producao' ? 1 : 2,
      razaosocial: empresa.razao_social,
      cnpj: cnpjClean,
      cpf: isPF ? (empresa.cpf || '').replace(/\D/g, '') : '',
      siglaUF: empresa.uf,
      CSC: empresa.csc_token || '',
      CSCid: empresa.csc_id || '',
    },
    certificado: {
      pfx_base64: certificate?.base64 || '',
      senha: certificate?.senha || '',
    },
    emitente: {
      IE: ieEmitenteFiscal(empresa.inscricao_estadual),
      CRT: crtMap[empresa.regime_tributario] || 1,
      CNAE: empresa.cnae_principal || '',
      xNome: empresa.razao_social,
      xFant: empresa.nome_fantasia || empresa.razao_social,
      ...(isPF
        ? { CPF: (empresa.cpf || '').replace(/\D/g, '') }
        : { CNPJ: (empresa.cnpj || '').replace(/\D/g, '') }),
      ender: {
        xLgr: empresa.logradouro || '',
        nro: empresa.numero || '',
        xBairro: empresa.bairro || '',
        cMun: empresa.codigo_municipio || '',
        xMun: empresa.municipio,
        UF: empresa.uf,
        CEP: (empresa.cep || '').replace(/\D/g, ''),
      },
    },
  };
}

/**
 * Cache de registro na API2. O cadastro/sync envia o certificado inteiro em
 * base64 a cada chamada — repetir isso em toda emissão custava segundos.
 * Só refaz o sync quando o TTL expira, quando a assinatura (api_key/certificado/
 * dados da empresa) muda, ou quando é forçado (ex.: rejeição 593).
 */
const REGISTER_TTL_MS = 10 * 60 * 1000;
const registerCache = new Map<string, { at: number; sig: string }>();

export function invalidarRegistroEmpresa(empresaId: string) {
  registerCache.delete(empresaId);
}

/**
 * Ensure an empresa is registered on the PHP fiscal API.
 * - Generates api_key_fiscal in Supabase if missing (Supabase = source of truth)
 * - Sends registration to PHP (which uses INSERT ... ON DUPLICATE KEY UPDATE)
 * - Returns the empresa with api_key_fiscal guaranteed
 */
async function ensureRegistered(
  supabase: any,
  empresaId: string,
  opts: { force?: boolean } = {},
): Promise<{ empresa: any; certificate: { base64: string; senha: string } | null; error?: string }> {
  const tStart = Date.now();
  // Fetch empresa
  const { data: empresa, error: empresaError } = await supabase
    .from('empresas')
    .select('*')
    .eq('id', empresaId)
    .single();

  if (empresaError || !empresa) {
    return { empresa: null, certificate: null, error: 'Empresa não encontrada' };
  }

  // Load certificate
  const certificate = await loadCertificate(supabase, empresaId);

  // Garantir que existe uma api_key_fiscal real (não "pending") ANTES do sync
  if (!empresa.api_key_fiscal || empresa.api_key_fiscal === 'pending') {
    const newKey = crypto.randomUUID().replace(/-/g, '');
    await supabase.from('empresas').update({ api_key_fiscal: newKey }).eq('id', empresaId);
    empresa.api_key_fiscal = newKey;
    console.log(`   🔑 Gerada nova api_key_fiscal: ${newKey.substring(0, 8)}...`);
    registerCache.delete(empresaId);
  }

  const sig = [
    empresa.api_key_fiscal,
    empresa.updated_at,
    empresa.ambiente,
    certificate?.base64?.length ?? 0,
  ].join('|');

  const cached = registerCache.get(empresaId);
  if (!opts.force && cached && cached.sig === sig && Date.now() - cached.at < REGISTER_TTL_MS) {
    console.log(`⏩ Registro API2 em cache (${Date.now() - tStart}ms, sem re-envio de certificado)`);
    return { empresa, certificate };
  }

  // Register/sync with PHP fiscal API and get the api_key PHP uses
  const registerBody = buildRegisterPayload(empresa, empresa.api_key_fiscal, certificate);

  try {
    const isPF = empresa.tipo_pessoa === 'PF';
    const doc = isPF ? empresa.cpf : empresa.cnpj;
    console.log(`📡 Syncing ${isPF ? 'PF' : 'PJ'} ${doc} with fiscal API...`);


    const response = await fetch(`${FISCAL_API_BASE_URL}/empresa/cadastrar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(registerBody),
    });

    const responseText = await response.text();
    console.log(`   PHP register response (${response.status}): ${responseText.substring(0, 300)}`);

    // Extract api_key from PHP response — PHP is source of truth for its own key
    try {
      // Strip PHP warnings to find JSON
      const jsonMatch = responseText.match(/\{[^{}]*"api_key"[^{}]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed.api_key && parsed.api_key !== empresa.api_key_fiscal) {
          empresa.api_key_fiscal = parsed.api_key;
          await supabase.from('empresas').update({ api_key_fiscal: parsed.api_key }).eq('id', empresaId);
          console.log(`   🔑 Saved PHP api_key: ${parsed.api_key.substring(0, 8)}...`);
        }
      }
    } catch {}

    registerCache.set(empresaId, {
      at: Date.now(),
      sig: [empresa.api_key_fiscal, empresa.updated_at, empresa.ambiente, certificate?.base64?.length ?? 0].join('|'),
    });
    console.log(`   ⏱️ registro/sync API2: ${Date.now() - tStart}ms`);
  } catch (err: any) {
    registerCache.delete(empresaId);
    console.warn(`⚠️ PHP registration failed (non-fatal): ${err.message}`);
  }

  return { empresa, certificate };
}


function buildNfceClientePayload(rawCliente: any, ambiente: string) {
  const cliente = rawCliente && typeof rawCliente === 'object' ? rawCliente : {};
  const nome = typeof cliente.nome === 'string' && cliente.nome.trim() ? cliente.nome.trim() : undefined;
  const rawDoc = [cliente.cpf, cliente.cnpj, cliente.cpf_cnpj, cliente.documento]
    .find((value) => (typeof value === 'string' && value.trim()) || typeof value === 'number');
  const documento = rawDoc !== undefined && rawDoc !== null ? String(rawDoc).replace(/\D/g, '') : '';

  if (documento.length > 11) {
    return nome ? { cnpj: documento, nome } : { cnpj: documento };
  }

  if (documento.length === 11) {
    return nome ? { cpf: documento, nome } : { cpf: documento };
  }

  if (ambiente === 'homologacao') {
    // CPF fictício válido para homologação (dígitos verificadores corretos).
    // Em produção a SEFAZ-RS rejeita 00000000000.
    console.log('⚠️ NFC-e em homologação sem documento do consumidor; aplicando CPF fictício de teste.');
    return { cpf: '11144477735', nome: nome || 'NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL' };
  }

  return {};
}

function buildNfcePaymentPayload(nfce: any) {
  return buildPaymentPayload(nfce, '65');
}

function buildPaymentPayload(doc: any, modelo: '55' | '65' = '55') {
  const entrada = doc.payload_entrada || {};
  const firstPresent = (...values: any[]) => values.find((value) => value !== undefined && value !== null && value !== '');
  const docTotal = Number(firstPresent(doc.valor_total, entrada.valor_total, entrada.total, 0));
  const isPaymentLike = (value: any) => value && typeof value === 'object' && [
    'tPag', 'tpag', 'forma', 'forma_pagamento', 'tipo_pagamento', 'codigo',
    'vPag', 'vpag', 'valor', 'valor_pagamento', 'total', 'card', 'cartao',
  ].some((key) => value[key] !== undefined && value[key] !== null && value[key] !== '');
  const rawPag = firstPresent(
    entrada.pagamento,
    entrada.pagamentos,
    entrada.formas_pagamento,
    entrada.forma_pagamento,
    entrada.pag?.detPag,
    entrada.detPag,
    entrada.pag
  );
  const rawList = Array.isArray(rawPag)
    ? rawPag
    : rawPag && typeof rawPag === 'object'
      ? (isPaymentLike(rawPag) ? [rawPag] : Object.values(rawPag))
      : (rawPag ? [rawPag] : []);
  // SEFAZ 871: NF-e de ajuste (3) e de devolução (4) só aceita "90 - Sem pagamento".
  const finalidade = String(firstPresent(doc.finalidade, entrada.finalidade, '1'));
  const exigeSemPagamento = modelo === '55' && (finalidade === '3' || finalidade === '4');
  const sourceList = exigeSemPagamento
    ? [{ tPag: '90', vPag: 0 }]
    : rawList.filter(Boolean).length > 0 ? rawList.filter(Boolean) : [{ tPag: '01', vPag: docTotal }];

  const detPag = sourceList.map((p: any) => {
    const card = p?.card ?? p?.cartao ?? p;
    const tPagRaw = firstPresent(p?.tPag, p?.tpag, p?.forma, p?.forma_pagamento, p?.tipo_pagamento, p?.codigo, '01');
    let tPag = String(tPagRaw).replace(/\D/g, '').padStart(2, '0').slice(-2) || '01';
    let rawVPag = Number(firstPresent(p?.vPag, p?.vpag, p?.valor, p?.valor_pagamento, p?.total, docTotal));
    // NF-e (55): "90 - Sem pagamento" é válido com a nota tendo valor (remessa, bonificação); o vPag vai zerado.
    if (tPag === '90' && modelo === '55') rawVPag = 0;
    // NFC-e (65) não aceita sem pagamento com valor: converte para 99 (Outros).
    if (tPag === '90' && modelo === '65' && docTotal > 0) {
      tPag = '99';
      if (!rawVPag || rawVPag <= 0) rawVPag = docTotal;
    }
    const vPag = Number(rawVPag).toFixed(2);

    const det: any = {
      indPag: Number(firstPresent(p?.indPag, p?.indpag, p?.indicador_pagamento, 0)),
      tPag,
      forma_pagamento: tPag,
      tipo_pagamento: tPag,
      vPag,
      valor_pagamento: vPag,
      valor: vPag,
    };
    // tPag=99 (Outros) exige xPag — SEFAZ rejeita com cStat 441 se ausente.
    if (tPag === '99') {
      const xPagIn = firstPresent(p?.xPag, p?.xpag, p?.descricao, p?.descricao_pagamento, 'Outros');
      det.xPag = String(xPagIn).slice(0, 60);
    }

    // Pagamentos eletrônicos exigem tpIntegra (NT 2020.006 v1.20):
    // 03/04 cartão crédito/débito, 10-13 vouchers, 17 PIX, 18 transferência bancária.
    const isCartaoReal = ['03','04','10','11','12','13'].includes(tPag);
    const isPixOuTransf = ['17','18'].includes(tPag);
    if (isPixOuTransf) {
      // PIX/transferência não devem levar grupo <card>; api2 antigo interpreta isso como cartão.
      Object.assign(det, { tpIntegra: 2, tipo_integracao: 2 });
    } else if (isCartaoReal) {
      const tpIntegraRaw = Number(firstPresent(card?.tpIntegra, card?.tpintegra, p?.tpIntegra, p?.tipo_integracao, 1));
      let tpIntegra = tpIntegraRaw === 2 ? 2 : 1;
      const cnpjCard = String(firstPresent(card?.CNPJ, card?.cnpj, p?.CNPJ, p?.cnpj, p?.cnpj_credenciadora, '')).replace(/\D/g, '');
      // tpIntegra=1 (integrado) exige CNPJ da credenciadora válido (14 díg). Sem CNPJ, força 2.
      if (tpIntegra === 1 && cnpjCard.length !== 14) tpIntegra = 2;
      const tBand = firstPresent(card?.tBand, card?.tband, p?.tBand, p?.bandeira_operadora);
      const cAut = firstPresent(card?.cAut, card?.caut, p?.cAut, p?.numero_autorizacao);
      const nsu = firstPresent(card?.NSU, card?.nsu, p?.NSU, p?.nsu);
      const cardPayload: any = { tpIntegra };
      if (tpIntegra === 1 && cnpjCard) {
        Object.assign(cardPayload, { CNPJ: cnpjCard, cnpj: cnpjCard, cnpj_credenciadora: cnpjCard });
      }
      if (tBand) Object.assign(cardPayload, { tBand: String(tBand).padStart(2, '0'), bandeira_operadora: String(tBand).padStart(2, '0') });
      if (cAut) Object.assign(cardPayload, { cAut: String(cAut), numero_autorizacao: String(cAut) });
      if (nsu) Object.assign(cardPayload, { NSU: String(nsu), nsu: String(nsu) });
      Object.assign(det, cardPayload, { card: cardPayload, cartao: cardPayload });
    }
    return det;
  });


  const totalPago = detPag.reduce((sum: number, pag: any) => sum + (Number(pag.vPag) || 0), 0);
  if (docTotal > 0 && totalPago + 0.009 < docTotal && detPag.length > 0) {
    const last = detPag[detPag.length - 1];
    // Não ajustar vPag quando tPag=90 (sem pagamento — vPag deve permanecer omitido)
    if (last.tPag !== '90') {
      const corrected = Number(last.vPag || 0) + (docTotal - totalPago);
      last.vPag = corrected.toFixed(2);
      last.valor_pagamento = last.vPag;
      last.valor = last.vPag;
    }
  }


  const primary = detPag[0];
  const pagamentosObj = Object.fromEntries(detPag.map((pag, idx) => [String(idx + 1), pag]));
  const vTroco = exigeSemPagamento ? 0 : Number(firstPresent(entrada.vTroco, entrada.troco, 0));
  const pagBlock = { ...(vTroco > 0 ? { vTroco: vTroco.toFixed(2) } : {}), detPag: pagamentosObj };

  return { detPag, primary, pagamentosObj, pagBlock, vTroco };
}

// ============================================================================
// MAIN HANDLER
// ============================================================================

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  // Health / build check
  if (req.method === 'GET') {
    const urlHealth = new URL(req.url);
    if (urlHealth.searchParams.get('build') === '1') {
      return new Response(
        JSON.stringify({ build: FISCAL_API_BUILD_ID, function: 'fiscal-api' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'X-Fiscal-Api-Build': FISCAL_API_BUILD_ID } },
      );
    }
    return new Response(
      JSON.stringify({
        status: 'ok',
        service: 'fiscal-api',
        build: FISCAL_API_BUILD_ID,
        timestamp: new Date().toISOString(),
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'X-Fiscal-Api-Build': FISCAL_API_BUILD_ID } },
    );
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  let bodyRef: any = null;
  try {
    const body = await req.json();
    bodyRef = body;
    const { action, empresa_id, nfce_id, nfe_id, mdfe_id } = body;

    // ========================================================================
    // ACTION: register_empresa
    // ========================================================================
    if (action === 'register_empresa') {
      const { empresa, certificate, error } = await ensureRegistered(supabase, empresa_id);

      if (error) {
        return new Response(
          JSON.stringify({ error }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      console.log(`✅ Empresa ${empresa.razao_social} synced (key: ${empresa.api_key_fiscal.substring(0, 8)}...)`);

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            api_key: empresa.api_key_fiscal,
            has_certificate: !!certificate,
          },
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // ========================================================================
    // ACTION: emit_nfce
    // ========================================================================
    if (action === 'emit_nfce') {
      if (!nfce_id) {
        return new Response(
          JSON.stringify({ error: 'nfce_id é obrigatório' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Get NFC-e data with items
      const { data: nfce, error: nfceError } = await supabase
        .from('nfce')
        .select('*, nfce_itens(*)')
        .eq('id', nfce_id)
        .single();

      if (nfceError || !nfce) {
        return new Response(
          JSON.stringify({ error: 'NFC-e não encontrada', details: nfceError?.message }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // 🛑 Guard: nota abortada para contingência não pode ser reprocessada.
      // Retorno tardio da SEFAZ / re-enfileiramento deve ser silenciosamente ignorado.
      if (nfce.status === 'abortada' || nfce.status === 'cancelada') {
        console.log(`⏭️  NFC-e ${nfce.numero} status=${nfce.status} — ignorando emissão (retorno tardio/duplicado).`);
        return new Response(
          JSON.stringify({ success: false, ignored: true, status: nfce.status, message: 'Nota abortada/cancelada — emissão ignorada' }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Auto-register empresa (ensures api_key, syncs with PHP, loads certificate)
      const { empresa, certificate, error: regError } = await ensureRegistered(supabase, nfce.empresa_id, { force: (nfce.tentativas || 0) > 0 });

      if (regError || !empresa) {
        return new Response(
          JSON.stringify({ error: regError || 'Empresa não encontrada' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Update status to processing
      await supabase.from('nfce').update({ status: 'processando' }).eq('id', nfce_id).not('status', 'in', '(abortada,cancelada,autorizada)');

      // Build payload for PHP
      // Aceita o consumidor em qualquer um dos blocos equivalentes enviados pelo ERP.
      const entradaNfce = nfce.payload_entrada || {};
      const blocoConsumidor = [entradaNfce.cliente, entradaNfce.destinatario, entradaNfce.dest, entradaNfce.consumidor]
        .find((b: any) => b && typeof b === 'object' && [b.cpf, b.cnpj, b.cpf_cnpj, b.documento]
          .some((v: any) => (typeof v === 'string' || typeof v === 'number') && String(v).replace(/\D/g, '').length >= 11));
      const clientePayload = buildNfceClientePayload(blocoConsumidor ?? entradaNfce.cliente, empresa.ambiente);

      const itensObj: Record<string, any> = {};
      const payloadItens: any[] = Array.isArray(nfce.payload_entrada?.itens) ? nfce.payload_entrada.itens : [];
      (nfce.nfce_itens || []).forEach((item: any, idx: number) => {
        const qtd = Number(item.quantidade) || 0;
        const vUnit = Number(item.valor_unitario) || 0;
        const vTotal = Number(item.valor_total) || +(qtd * vUnit).toFixed(2);
        const cstPis = item.cst_pis || '49';
        const cstCofins = item.cst_cofins || '49';
        const aliqPis = Number(item.aliquota_pis) || 0;
        const aliqCofins = Number(item.aliquota_cofins) || 0;
        const aliqIcms = Number(item.aliquota_icms) || 0;

        // Reforma Tributária (opt-in): campos IBS/CBS chegam via payload_entrada.itens
        // (nfce_itens ainda não persiste essas colunas). Casamos por índice e, se
        // não bater, tentamos por código de produto.
        const rawEntrada = payloadItens[idx]
          || payloadItens.find((it: any) => String(it?.codigo ?? it?.codigo_produto ?? '') === String(item.codigo_produto ?? '')) 
          || {};
        const itemComReforma = { ...item, ...rawEntrada, valor_total: vTotal };

        // PHP/sped-nfe: envia todos os aliases para garantir que <xProd> e <cProd>
        // sejam preenchidos sempre com os dados reais recebidos do cliente.
        const descProduto = String(item.descricao ?? '').trim() || 'PRODUTO';
        const codProduto = String(item.codigo_produto ?? '').trim() || String(idx + 1).padStart(3, '0');
        const itemData: any = {
          // Descrição (todos os aliases conhecidos)
          descricao: descProduto,
          descricao_produto: descProduto,
          nome: descProduto,
          produto: descProduto,
          xProd: descProduto,
          quantidade: qtd,
          valor_unitario: vUnit,
          // PHP exige valor_total para montar <vProd>; enviar também aliases por segurança
          valor_total: vTotal,
          valor_bruto: vTotal,
          // Código do produto (todos os aliases conhecidos)
          codigo: codProduto,
          codigo_produto: codProduto,
          cProd: codProduto,
          // GTIN (cEAN/cEANTrib) — 'SEM GTIN' quando nenhum válido
          ...(() => { const g = resolverGtin([item, rawEntrada]); return { cean: g.cean || 'SEM GTIN', cEAN: g.cean || 'SEM GTIN', cean_trib: g.cean_trib || 'SEM GTIN', cEANTrib: g.cean_trib || 'SEM GTIN' }; })(),
          ncm: item.ncm,
          cfop: item.cfop,
          unidade: item.unidade,
          uCom: item.unidade,
          uTrib: item.unidade,
          // ICMS (regime simples → CSOSN; regime normal → CST)
          cst_icms: item.cst_icms,
          csosn: item.csosn,
          aliquota_icms: aliqIcms,
          base_calculo_icms: vTotal,
          valor_icms: +((vTotal * aliqIcms) / 100).toFixed(2),
          // PIS
          cst_pis: cstPis,
          aliquota_pis: aliqPis,
          base_calculo_pis: vTotal,
          valor_pis: +((vTotal * aliqPis) / 100).toFixed(2),
          // COFINS
          cst_cofins: cstCofins,
          aliquota_cofins: aliqCofins,
          base_calculo_cofins: vTotal,
          valor_cofins: +((vTotal * aliqCofins) / 100).toFixed(2),
        };

        // ===== Combustível (monofásico / ICMS 61) =====
        // ERP envia blocos aninhados: item.imposto.ICMS.ICMS61 e item.comb
        // O sped-nfe precisa desses campos no topo do item + chamada tagcomb.
        const rawImposto: any = (rawEntrada as any)?.imposto || {};
        const rawIcms: any = rawImposto?.ICMS || {};
        const icms61Node: any = rawIcms?.ICMS61
          || (String((rawEntrada as any)?.cst_icms ?? (rawEntrada as any)?.CST ?? '') === '61' ? rawEntrada : null);
        if (icms61Node) {
          itemData.cst_icms = '61';
          itemData.CST = '61';
          itemData.qBCMonoRet   = Number(icms61Node.qBCMonoRet   ?? (rawEntrada as any).qBCMonoRet   ?? 0);
          itemData.adRemICMSRet = Number(icms61Node.adRemICMSRet ?? (rawEntrada as any).adRemICMSRet ?? 0);
          itemData.vICMSMonoRet = Number(icms61Node.vICMSMonoRet ?? (rawEntrada as any).vICMSMonoRet ?? 0);
          // Zera bases ICMS próprio (não se aplicam em monofásico retido anteriormente)
          itemData.base_calculo_icms = 0;
          itemData.valor_icms = 0;
          itemData.aliquota_icms = 0;
        }
        // Ajusta CST PIS/COFINS quando ERP envia grupos explícitos (PISNT/COFINSNT etc.)
        const pisNode: any = rawImposto?.PIS?.PISNT || rawImposto?.PIS?.PISOutr || rawImposto?.PIS?.PISAliq;
        if (pisNode?.CST) itemData.cst_pis = String(pisNode.CST);
        const cofNode: any = rawImposto?.COFINS?.COFINSNT || rawImposto?.COFINS?.COFINSOutr || rawImposto?.COFINS?.COFINSAliq;
        if (cofNode?.CST) itemData.cst_cofins = String(cofNode.CST);
        // Bloco de combustível (grupo LA — obrigatório para CFOP de combustível)
        if ((rawEntrada as any)?.comb) {
          itemData.comb = (rawEntrada as any).comb;
        }

        // IBS/CBS (Reforma Tributária) — opt-in por empresa e só se o item traz os campos.
        // Mesmo gating usado na NF-e para não quebrar clientes existentes.
        if ((empresa as any)?.enviar_ibs_cbs && itemTemReformaTributaria(itemComReforma)) {
          const ibscbs = buildIbscbsBlock(itemComReforma, vTotal);
          if (ibscbs) {
            itemData.ibs_cbs = ibscbs;
            itemData.IBSCBS = ibscbs;
            itemData.ibscbs = ibscbs;
            itemData.gIBSCBS = ibscbs;
          }
          aplicarCamposReformaApi2(itemData, itemComReforma);
        }

        itensObj[String(idx)] = itemData;
      });

      const tpAmb = empresa.ambiente === 'producao' ? 1 : 2;
      const { detPag: pagArray, primary: primaryPayment, pagamentosObj, pagBlock, vTroco } = buildNfcePaymentPayload(nfce);
      // cNF estável: retransmissões geram XML idêntico → elimina 539 por digest diferente
      const cNFEstavel = cNFDeterministico(nfce.id, nfce.numero, nfce.serie);
      // Contingência offline (tpEmis=9) exige dhCont + xJust no XML
      const tpEmisNfce = Number((body as any)?.tp_emis ?? (nfce as any).tp_emis ?? 1) === 9 ? 9 : 1;
      const contBlock = tpEmisNfce === 9 ? {
        tpEmis: 9,
        // TDataHora: sem milissegundos e com offset -03:00 (evita rejeição de schema)
        dhCont: (() => {
          const d = new Date((nfce as any).contingencia_dh || nfce.data_emissao || Date.now());
          return isoSaoPauloFiscal(isNaN(d.getTime()) ? new Date() : d);
        })(),
        xJust: (nfce as any).contingencia_justificativa || 'SEFAZ indisponivel - emissao em contingencia offline',
      } : { tpEmis: 1 };
      const payload: any = {
        cNF: cNFEstavel,
        ...contBlock,
        api_key: empresa.api_key_fiscal,
        ind_sinc: 1,
        tpAmb,
        siglaUF: empresa.uf,
        CSC: empresa.csc_token || '',
        CSCid: empresa.csc_id || '',
        sped_config: {
          tpAmb,
          siglaUF: empresa.uf,
          CSC: empresa.csc_token || '',
          CSCid: empresa.csc_id || '',
          razaosocial: empresa.razao_social,
          cnpj: (empresa.cnpj || '').replace(/\D/g, ''),
        },
        // Pagamento também no top-level em formato plano e estruturado.
        // O PHP legado lia forma_pagamento no topo; se isso não existir ele força dinheiro.
        tPag: primaryPayment.tPag,
        forma_pagamento: primaryPayment.tPag,
        tipo_pagamento: primaryPayment.tPag,
        vPag: primaryPayment.vPag,
        valor_pagamento: primaryPayment.vPag,
        valor_pago: primaryPayment.vPag,
        tpIntegra: primaryPayment.tpIntegra,
        tipo_integracao: primaryPayment.tpIntegra,
        CNPJ: primaryPayment.CNPJ,
        cnpj_credenciadora: primaryPayment.cnpj_credenciadora,
        tBand: primaryPayment.tBand,
        bandeira_operadora: primaryPayment.bandeira_operadora,
        cAut: primaryPayment.cAut,
        numero_autorizacao: primaryPayment.numero_autorizacao,
        NSU: primaryPayment.NSU,
        nsu: primaryPayment.nsu,
        pag: pagBlock,
        pagamentos: pagamentosObj,
        pagamento: primaryPayment,
        formas_pagamento: pagamentosObj,
        detPag: pagamentosObj,
        nota: {
          cNF: cNFEstavel,
          ...contBlock,
          numero: parseInt(nfce.numero, 10).toString(),
          serie: parseInt(nfce.serie, 10).toString(),
          valor_total: nfce.valor_total,
          tPag: primaryPayment.tPag,
          forma_pagamento: primaryPayment.tPag,
          tipo_pagamento: primaryPayment.tPag,
          vPag: primaryPayment.vPag,
          valor_pagamento: primaryPayment.vPag,
          valor_pago: primaryPayment.vPag,
          tpIntegra: primaryPayment.tpIntegra,
          tipo_integracao: primaryPayment.tpIntegra,
          CNPJ: primaryPayment.CNPJ,
          cnpj_credenciadora: primaryPayment.cnpj_credenciadora,
          tBand: primaryPayment.tBand,
          bandeira_operadora: primaryPayment.bandeira_operadora,
          cAut: primaryPayment.cAut,
          numero_autorizacao: primaryPayment.numero_autorizacao,
          NSU: primaryPayment.NSU,
          nsu: primaryPayment.nsu,
          ...((clientePayload?.cpf || clientePayload?.cnpj) ? { cliente: clientePayload } : {}),
          // PHP exige array (não stdClass) em fiscal_tag_ibscbs_tot — enviar como JSON array
          itens: Object.values(itensObj),
          // Pagamento em todos os formatos/aliases conhecidos do PHP/sped-nfe
          pag: pagBlock,
          pagamentos: pagamentosObj,
          pagamento: primaryPayment,
          formas_pagamento: pagamentosObj,
          detPag: pagamentosObj,
          // Manter também versão objeto-indexada (algumas versões do PHP exigem)
          pagamentos_obj: pagamentosObj,
          ...(vTroco > 0 ? { vTroco: vTroco.toFixed(2), troco: vTroco.toFixed(2) } : {}),
        },
      };

      // Always include certificate in emission payload
      if (certificate) {
        payload.certificado = {
          pfx_base64: certificate.base64,
          senha: certificate.senha,
        };
      }

      console.log(`📡 Emitting NFC-e ${nfce.numero} via fiscal API...`);
      console.log(`   pag payload: ${JSON.stringify(pagBlock)}`);

      const emitUrl = `${FISCAL_API_BASE_URL}/nfce/emitir?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`;
      const { response, text: responseText, data: responseDataParsed } = await postWithRetry(
        emitUrl,
        payload,
        {
          maxAttempts: 5,
          label: `NFC-e ${nfce.numero} emit`,
          headers: {
          'X-Api-Key': empresa.api_key_fiscal,
          'Authorization': `Bearer ${empresa.api_key_fiscal}`,
          },
        },
      );
      console.log(`📡 NFC-e emit response (${response.status}):`, responseText.substring(0, 500));

      let responseData: any = responseDataParsed;
      try {
        if (!responseData && responseText) responseData = JSON.parse(responseText);
      } catch {
        console.error('❌ Non-JSON response:', responseText.substring(0, 300));
        await supabase.from('nfce').update({
          status: 'rejeitada',
          erro_processamento: `API fiscal retornou resposta inválida (status ${response.status})`,
          motivo_retorno: responseText.substring(0, 500),
        }).eq('id', nfce_id).neq('status', 'abortada').neq('status', 'cancelada');

        await supabase.rpc('registrar_log', {
          p_empresa_id: nfce.empresa_id,
          p_nfce_id: nfce_id,
          p_token_api_id: nfce.token_api_id || empresa.id,
          p_tipo: 'erro',
          p_categoria: 'emissao',
          p_mensagem: `NFC-e ${nfce.numero}: resposta não-JSON (status ${response.status})`,
          p_detalhes: { raw_response: responseText.substring(0, 500) },
        });

        return new Response(
          JSON.stringify({ error: 'API fiscal retornou resposta inválida', details: responseText.substring(0, 300) }),
          { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // ---- Recuperação automática de duplicidade [539] ----
      const respostaFalhou = !response.ok
        || String(responseData?.status || '') === 'rejeitada'
        || ['539'].includes(String(responseData?.cStat || responseData?.codigo_retorno || ''));
      if (respostaFalhou && respostaIndicaDuplicidade(responseData)) {
        const rec = await recuperarDuplicidade539({
          empresaApiKey: empresa.api_key_fiscal,
          uf: empresa.uf,
          cpfCnpj: (empresa.cnpj || (empresa as any).cpf || '').replace(/\D/g, ''),
          modelo: '65',
          numero: nfce.numero,
          serie: nfce.serie,
          dataEmissao: nfce.data_emissao,
          tpEmis: Number((nfce as any).tp_emis || 1),
          cNF: cNFEstavel,
          respostaErro: responseData,
          label: `NFC-e ${nfce.numero}`,
        });
        if (rec) {
          await supabase.from('nfce').update(rec.updateData).eq('id', nfce_id).neq('status', 'abortada').neq('status', 'cancelada');
          try { await supabase.functions.invoke('send-webhook', { body: { nfce_id, evento: 'nfce.autorizada' } }); } catch {}
          return new Response(
            JSON.stringify({ success: true, recuperada_539: true, data: { ...rec.updateData, id: nfce_id } }),
            { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
          );
        }
      }

      // ---- Contingência automática quando a SEFAZ está fora do ar ----
      if (!response.ok && respostaIndicaSefazIndisponivel(responseData) && Number((nfce as any).tp_emis || 1) !== 9) {
        try {
          const agora = new Date();
          await supabase.from('nfce').update({
            status: 'contingencia',
            tp_emis: 9,
            contingencia_dh: agora.toISOString(),
            contingencia_justificativa: 'SEFAZ indisponível — contingência offline automática',
            erro_processamento: null,
            motivo_retorno: String(responseData?.erro || responseData?.error || 'SEFAZ indisponível').substring(0, 500),
          }).eq('id', nfce_id).neq('status', 'abortada').neq('status', 'cancelada');
          await supabase.from('nfce_contingencia_queue').insert({
            nfce_id,
            empresa_id: nfce.empresa_id,
            status: 'pendente',
            emitida_em: agora.toISOString(),
            proxima_tentativa: new Date(agora.getTime() + 60_000).toISOString(),
            prazo_final: new Date(agora.getTime() + 24 * 60 * 60 * 1000).toISOString(),
          });
          console.log(`🟠 NFC-e ${nfce.numero}: SEFAZ indisponível — entrou em contingência offline automática`);
          return new Response(
            JSON.stringify({ success: true, contingencia: true, data: { id: nfce_id, status: 'contingencia' } }),
            { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
          );
        } catch (contErr) {
          console.error('⚠️ Falha ao acionar contingência automática:', (contErr as Error)?.message);
        }
      }

      if (!response.ok) {
        await supabase.from('nfce').update({
          status: 'rejeitada',
          erro_processamento: responseData.error || 'Erro na API fiscal',
          motivo_retorno: JSON.stringify(responseData),
        }).eq('id', nfce_id).neq('status', 'abortada').neq('status', 'cancelada');

        await supabase.rpc('registrar_log', {
          p_empresa_id: nfce.empresa_id,
          p_nfce_id: nfce_id,
          p_token_api_id: nfce.token_api_id || empresa.id,
          p_tipo: 'erro',
          p_categoria: 'emissao',
          p_mensagem: `Erro NFC-e ${nfce.numero}: ${responseData.error || 'Erro desconhecido'}`,
          p_detalhes: responseData,
        });

        return errorResponse(
          friendlySefazError(responseData, { acao: 'emitir' }),
          { details: responseData, sefaz: String(responseData?.erro || responseData?.xMotivo || '') }
        );
      }

      // Success - update NFC-e
      const updateData = buildNfUpdateData(responseData);

      // Extract QR Code from XML if not present
      if (!updateData.qrcode_url && updateData.xml_retorno) {
        try {
          let xmlStr = updateData.xml_retorno;
          if (!xmlStr.startsWith('<') && !xmlStr.startsWith('<?')) xmlStr = atob(xmlStr);
          const qrMatch = xmlStr.match(/<qrCode>(.*?)<\/qrCode>/);
          if (qrMatch?.[1]) updateData.qrcode_url = qrMatch[1];
          if (!updateData.data_autorizacao) {
            const dhMatch = xmlStr.match(/<dhRecbto>(.*?)<\/dhRecbto>/);
            if (dhMatch?.[1]) updateData.data_autorizacao = dhMatch[1];
          }
        } catch {}
      }

      await supabase.from('nfce').update(updateData).eq('id', nfce_id).neq('status', 'abortada').neq('status', 'cancelada');

      await supabase.rpc('registrar_log', {
        p_empresa_id: nfce.empresa_id,
        p_nfce_id: nfce_id,
        p_token_api_id: nfce.token_api_id || empresa.id,
        p_tipo: 'sucesso',
        p_categoria: 'emissao',
        p_mensagem: `NFC-e ${nfce.numero} ${updateData.status} via API fiscal`,
        p_detalhes: { protocolo: updateData.protocolo, chave_acesso: updateData.chave_acesso, qrcode_url: updateData.qrcode_url },
      });

      // Dispatch webhook
      try {
        const evento = updateData.status === 'autorizada' ? 'nfce.autorizada' :
                       updateData.status === 'rejeitada' ? 'nfce.rejeitada' : 'nfce.processando';
        await supabase.functions.invoke('send-webhook', { body: { nfce_id, evento } });
      } catch {}

      return new Response(
        JSON.stringify({ success: true, data: { ...updateData, id: nfce_id } }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // ========================================================================
    // ACTION: emit_nfe
    // ========================================================================
    if (action === 'emit_nfe') {
      const nfeId = nfe_id;
      if (!nfeId) {
        return new Response(
          JSON.stringify({ error: 'nfe_id é obrigatório' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Get NF-e data with items
      const { data: nfe, error: nfeError } = await supabase
        .from('nfe')
        .select('*, nfe_itens(*)')
        .eq('id', nfeId)
        .single();

      if (nfeError || !nfe) {
        return new Response(
          JSON.stringify({ error: 'NF-e não encontrada', details: nfeError?.message }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Auto-register empresa
      const { empresa, certificate, error: regError } = await ensureRegistered(supabase, nfe.empresa_id, { force: (nfe.tentativas || 0) > 0 });

      if (regError || !empresa) {
        return new Response(
          JSON.stringify({ error: regError || 'Empresa não encontrada' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Update status to processing
      // Reconstrução de XML autorizado (recuperar DANFE) — não transmite nem altera status
      const reconstruirXml = !!(body?.reconstruir_xml);
      if (!reconstruirXml) {
        await supabase.from('nfe').update({ status: 'processando' }).eq('id', nfeId);
      }

      const isPF = empresa.tipo_pessoa === 'PF';
      const empresaCRT = ({ simples_nacional: 1, mei: 4, lucro_presumido: 3, lucro_real: 3 } as Record<string, number>)[empresa.regime_tributario] || 1;
      const isSimples = empresaCRT === 1 || empresaCRT === 4;

      // Build items with full tax data
      const itensObj: Record<string, any> = {};
      const payloadEntradaItens = nfe.payload_entrada || {};
      (nfe.nfe_itens || []).forEach((rawItem: any, idx: number) => {
        const item = mergeItemComPayloadEntrada(rawItem, payloadEntradaItens, idx + 1);
        const descProduto = String(item.descricao ?? '').trim();
        const codProduto = String(item.codigo_produto ?? item.codigo ?? '').trim();
        if (!descProduto || !codProduto) {
          throw new Error(`NF-e ${nfe.numero}: item ${idx + 1} sem código ou descrição do produto no payload original`);
        }
        const forbiddenTestProductPattern = new RegExp(['produto', 'teste'].join('\\s*'), 'i');
        if (forbiddenTestProductPattern.test(descProduto)) {
          throw new Error(`NF-e ${nfe.numero}: item ${idx + 1} contém descrição genérica de teste proibida`);
        }
        const quantidade = Number(item.quantidade) || 0;
        const valorUnitario = Number(item.valor_unitario) || 0;
        const valorTotal = Number(item.valor_total ?? quantidade * valorUnitario);
        const unidade = String(item.unidade || 'UN').trim();

        // ===== Guard CST 51 (diferimento) — autoritativo =====
        // SEFAZ N17a/N12: para CST 51, vICMSOp = vBC*pICMS/100, vICMSDif = vICMSOp*pDif/100,
        // vICMS = vICMSOp - vICMSDif. ERP pode enviar vICMSOp=0 ou vICMS calculado
        // sem considerar diferimento — recomputamos só quando os campos vieram null/undefined.
        // ⚠️ Se o usuário ZEROU explicitamente no ERP (valor 0), respeita o zero:
        // não recalcula vBC a partir de valor_total, senão o totalizador (que respeita 0)
        // diverge do item → Rejeição 531 (Total da BC ICMS difere do somatório dos itens).
        if (!isSimples && shouldZeroCst51(item)) {
          zeroCst51Icms(item);
        } else if (!isSimples && String(item.cst_icms || '') === '51') {
          // Só preenche defaults quando o campo é null/undefined, NUNCA quando é 0 explícito.
          if (item.aliquota_icms == null) item.aliquota_icms = 18;
          if (item.p_diferimento == null) item.p_diferimento = 100;
          if (item.base_calculo_icms == null) item.base_calculo_icms = valorTotal;
          const vbcCalc  = Number(item.base_calculo_icms) || 0;
          const pIcms    = Number(item.aliquota_icms) || 0;
          const pDifCalc = Number(item.p_diferimento) || 0;
          const vIcmsOp  = +(vbcCalc * pIcms / 100).toFixed(2);
          const vIcmsDif = +(vIcmsOp * pDifCalc / 100).toFixed(2);
          item.valor_icms_op  = vIcmsOp;
          item.valor_icms_dif = vIcmsDif;
          item.valor_icms     = +(vIcmsOp - vIcmsDif).toFixed(2);
        }
        if (isSimples && isCsosnSemBaseIcms(item)) {
          zeroIcmsSimplesSemPermissaoCredito(item);
        }

        const baseIcms = item.base_calculo_icms ?? (isSimples ? 0 : valorTotal);
        const aliquotaIcms = item.aliquota_icms ?? 0;
        const valorIcms = item.valor_icms ?? +((Number(baseIcms) * Number(aliquotaIcms)) / 100).toFixed(2);
        const itemData: any = {
          descricao: descProduto,
          descricao_produto: descProduto,
          nome_produto: descProduto,
          produto: descProduto,
          xProd: descProduto,
          quantidade,
          qCom: quantidade,
          qTrib: quantidade,
          valor_unitario: valorUnitario,
          vUnCom: valorUnitario,
          vUnTrib: valorUnitario,
          valor_total: valorTotal,
          vProd: valorTotal,
          codigo: codProduto,
          codigo_produto: codProduto,
          cod_produto: codProduto,
          cProd: codProduto,
          ncm: item.ncm,
          NCM: item.ncm,
          cfop: item.cfop,
          CFOP: item.cfop,
          unidade,
          uCom: unidade,
          uTrib: unidade,
          // Códigos de barras (cEAN/cEANTrib): "SEM" quando ausente (exigência NT 2016)
          cean: item.cean || 'SEM GTIN',
          cEAN: item.cean || 'SEM GTIN',
          cean_trib: item.cean_trib || item.cean || 'SEM GTIN',
          cEANTrib: item.cean_trib || item.cean || 'SEM GTIN',
          ...(item.ex_tipi ? { ex_tipi: item.ex_tipi, EXTIPI: item.ex_tipi } : {}),
          ...(item.cest ? { cest: item.cest, CEST: item.cest } : {}),
          ...(item.cnpj_fab ? { cnpj_fab: item.cnpj_fab, CNPJFab: item.cnpj_fab } : {}),
          ...(item.ind_escala ? { ind_escala: item.ind_escala, indEscala: item.ind_escala } : {}),
          ...(item.inf_ad_prod ? { inf_ad_prod: item.inf_ad_prod, infAdProd: item.inf_ad_prod } : {}),
          // Pedido de compra do cliente (xPed / nItemPed): opcional, vem do Emit por item
          ...(item.x_ped ? { x_ped: String(item.x_ped).trim().slice(0, 15), xPed: String(item.x_ped).trim().slice(0, 15) } : {}),
          ...(item.x_ped && item.n_item_ped ? { n_item_ped: String(item.n_item_ped).replace(/\D/g, '').slice(0, 6), nItemPed: String(item.n_item_ped).replace(/\D/g, '').slice(0, 6) } : {}),
          // Rastreabilidade de lote (tag rastro, NT2016_002): opcional, vem do Emit por item
          ...(item.n_lote && item.d_fab && item.d_val ? {
            n_lote: String(item.n_lote).trim().slice(0, 20),
            nLote: String(item.n_lote).trim().slice(0, 20),
            q_lote: Number(item.q_lote ?? quantidade),
            qLote: Number(item.q_lote ?? quantidade),
            d_fab: String(item.d_fab).slice(0, 10),
            dFab: String(item.d_fab).slice(0, 10),
            d_val: String(item.d_val).slice(0, 10),
            dVal: String(item.d_val).slice(0, 10),
          } : {}),
          // DIFAL (ICMSUFDest) calculado pelo Emit: repassado ao motor PHP
          ...(item.icms_uf_dest && typeof item.icms_uf_dest === 'object' ? { icms_uf_dest: item.icms_uf_dest } : {}),
          // ICMS: regime Simples (CRT 1/4) usa CSOSN; regime Normal (CRT 3) usa CST
          crt: empresaCRT,
          CRT: empresaCRT,
          orig: item.origem ?? '0',
          ...(isSimples
            ? {
                csosn: item.csosn || '102',
                CSOSN: item.csosn || '102',
                icms: { orig: item.origem ?? '0', CSOSN: item.csosn || '102', pCredSN: item.p_cred_sn || 0, vCredICMSSN: item.valor_cred_icms_sn || 0 },
              }
            : {
                cst_icms: item.cst_icms || '00',
                cst: item.cst_icms || '00',
                CST: item.cst_icms || '00',
                icms: {
                  orig: item.origem ?? '0',
                  CST: item.cst_icms || '00',
                  modBC: '0',
                  vBC: baseIcms,
                  pICMS: aliquotaIcms,
                  vICMS: valorIcms,
                },
              }),
          aliquota_icms: aliquotaIcms,
          base_calculo_icms: baseIcms,
          valor_icms: valorIcms,
          // ICMS extras (suporte completo a todos CSTs/CSOSNs)
          p_red_bc: item.p_red_bc || 0,
          pRedBC: item.p_red_bc || 0,
          mod_bc: item.mod_bc || '3',
          modBC: item.mod_bc || '3',
          p_diferimento: item.p_diferimento || 0,
          pDif: item.p_diferimento || 0,
          valor_icms_op: item.valor_icms_op || 0,
          vICMSOp: item.valor_icms_op || 0,
          valor_icms_dif: item.valor_icms_dif || 0,
          motivo_desoneracao: item.motivo_desoneracao || null,
          motDesICMS: item.motivo_desoneracao || null,
          valor_icms_desonerado: item.valor_icms_desonerado || 0,
          vICMSDeson: item.valor_icms_desonerado || 0,
          p_cred_sn: item.p_cred_sn || 0,
          pCredSN: item.p_cred_sn || 0,
          valor_cred_icms_sn: item.valor_cred_icms_sn || 0,
          vCredICMSSN: item.valor_cred_icms_sn || 0,
          aliquota_fcp: item.aliquota_fcp || 0,
          // ICMS-ST
          base_calculo_icms_st: item.base_calculo_icms_st || 0,
          vBCST: item.base_calculo_icms_st || 0,
          aliquota_icms_st: item.aliquota_icms_st || 0,
          pICMSST: item.aliquota_icms_st || 0,
          mva_icms_st: item.mva_icms_st || 0,
          pMVAST: item.mva_icms_st || 0,
          p_red_bc_st: item.p_red_bc_st || 0,
          pRedBCST: item.p_red_bc_st || 0,
          mod_bc_st: item.mod_bc_st || '4',
          modBCST: item.mod_bc_st || '4',
          valor_icms_st: item.valor_icms_st || 0,
          vICMSST: item.valor_icms_st || 0,
          cst_ipi: item.cst_ipi || '99',
          aliquota_ipi: item.aliquota_ipi ?? 0,
          // ⚠️ Usar ?? (não ||) para respeitar zeros explícitos vindos do ERP.
          // Se o usuário zerou no ERP, o XML DEVE sair zerado.
          base_calculo_ipi: item.base_calculo_ipi ?? item.valor_total ?? 0,
          valor_ipi: item.valor_ipi ?? +(((item.base_calculo_ipi ?? item.valor_total ?? 0) * (item.aliquota_ipi ?? 0)) / 100).toFixed(2),
          vIPI: item.valor_ipi ?? +(((item.base_calculo_ipi ?? item.valor_total ?? 0) * (item.aliquota_ipi ?? 0)) / 100).toFixed(2),
          valor_ipi_total: item.valor_ipi ?? +(((item.base_calculo_ipi ?? item.valor_total ?? 0) * (item.aliquota_ipi ?? 0)) / 100).toFixed(2),
          c_enq_ipi: item.c_enq_ipi || '999',
          cEnq: item.c_enq_ipi || '999',
          cst_pis: item.cst_pis || '99',
          aliquota_pis: item.aliquota_pis ?? 0,
          // Se ERP zerou alíquota e valor de PIS, zera a base também (respeita PIS isento/não-tributado)
          base_calculo_pis: ((Number(item.aliquota_pis) || 0) === 0 && (Number(item.valor_pis) || 0) === 0)
            ? 0
            : (item.base_calculo_pis ?? item.valor_total ?? 0),
          valor_pis: item.valor_pis ?? 0,
          cst_cofins: item.cst_cofins || '99',
          aliquota_cofins: item.aliquota_cofins ?? 0,
          base_calculo_cofins: ((Number(item.aliquota_cofins) || 0) === 0 && (Number(item.valor_cofins) || 0) === 0)
            ? 0
            : (item.base_calculo_cofins ?? item.valor_total ?? 0),
          valor_cofins: item.valor_cofins ?? 0,
          // PHP NFePHP field names
          vBC_pis: ((Number(item.aliquota_pis) || 0) === 0 && (Number(item.valor_pis) || 0) === 0)
            ? 0
            : (item.base_calculo_pis ?? valorTotal ?? 0),
          pPIS: item.aliquota_pis ?? 0,
          vPIS: item.valor_pis ?? 0,
          vBC_cofins: ((Number(item.aliquota_cofins) || 0) === 0 && (Number(item.valor_cofins) || 0) === 0)
            ? 0
            : (item.base_calculo_cofins ?? valorTotal ?? 0),
          pCOFINS: item.aliquota_cofins ?? 0,
          vCOFINS: item.valor_cofins ?? 0,
          vBC_icms: baseIcms,
        };

        // IBS/CBS (Reforma Tributária) — Grupo UB oficial NFe 4.00
        // Gated by empresa.enviar_ibs_cbs (default false) — api2 sped-nfe ainda usa XSD 4.00 e rejeita IBSCBS
        if ((empresa as any)?.enviar_ibs_cbs) {
          const ibscbs = buildIbscbsBlock(item, valorTotal);
          if (ibscbs) {
            itemData.ibs_cbs = ibscbs;
            itemData.IBSCBS = ibscbs;
            itemData.ibscbs = ibscbs;
            itemData.gIBSCBS = ibscbs;
          }
          aplicarCamposReformaApi2(itemData, item);
        }

        // Imposto Seletivo
        if (item.cst_is) {
          itemData.imposto_seletivo = {
            CSTIS: item.cst_is,
            cClassTribIS: item.c_class_trib_is || '',
            vBCIS: item.vbc_is || 0,
            pIS: item.aliquota_is || 0,
            vIS: item.valor_is || 0,
          };
        }

        if (item.ind_bem_movel_usado) itemData.indBemMovelUsado = item.ind_bem_movel_usado;

        itensObj[String(idx)] = itemData;
      });

      // Build destinatário
      const clientePayload: any = {};
      if (nfe.dest_cpf_cnpj) {
        const doc = nfe.dest_cpf_cnpj.replace(/\D/g, '');
        if (doc.length > 11) clientePayload.cnpj = doc;
        else clientePayload.cpf = doc;
      }
      if (nfe.dest_nome) clientePayload.nome = nfe.dest_nome;
      const ieClean = nfe.dest_ie ? nfe.dest_ie.replace(/\D/g, '') : null;
      if (ieClean) clientePayload.ie = ieClean;
      if (nfe.dest_email) clientePayload.email = nfe.dest_email;
      clientePayload.indIEDest = ieClean ? 1 : 9;
      if (nfe.dest_logradouro) {
        clientePayload.logradouro = nfe.dest_logradouro;
        clientePayload.numero = nfe.dest_numero || 'SN';
        clientePayload.bairro = nfe.dest_bairro || '';
        clientePayload.cMun = nfe.dest_codigo_municipio || '';
        clientePayload.xMun = nfe.dest_municipio || '';
        clientePayload.uf = nfe.dest_uf || '';
        clientePayload.cep = (nfe.dest_cep || '').replace(/\D/g, '');
        const _cplDest = String(nfe.dest_complemento || '').trim();
        if (_cplDest) clientePayload.complemento = _cplDest.slice(0, 60);
      }

      // Build pagamentos (NT2016/v4: <pag> obrigatório em NF-e modelo 55)
      const { detPag: nfePagArray, primary: nfePrimaryPag, pagamentosObj: nfePagObj, pagBlock: nfePagBlock, vTroco: nfeVTroco } = buildPaymentPayload(nfe);

      // Cobrança / duplicatas (<cobr>) — necessário p/ tPag=15 (boleto) com indPag=1 (a prazo)
      const cobrancaSrc = nfe.payload_entrada?.cobranca || nfe.payload_entrada?.cobr || null;
      let cobrancaPayload: any = null;
      if (cobrancaSrc) {
        const dupListRaw = Array.isArray(cobrancaSrc.dup)
          ? cobrancaSrc.dup
          : (Array.isArray(cobrancaSrc.duplicatas) ? cobrancaSrc.duplicatas : []);
        const dupList = dupListRaw.map((d: any, i: number) => ({
          nDup: String(d?.nDup ?? d?.numero ?? String(i + 1).padStart(3, '0')).padStart(3, '0').slice(-3),
          dVenc: d?.dVenc ?? d?.data_vencimento ?? d?.vencimento,
          vDup: Number(d?.vDup ?? d?.valor ?? 0).toFixed(2),
        })).filter((d: any) => d.dVenc && Number(d.vDup) > 0);

        const fatSrc = cobrancaSrc.fat || cobrancaSrc.fatura || {};
        const vOrig = Number(fatSrc.vOrig ?? fatSrc.valor_original ?? nfe.valor_total ?? 0);
        const vDesc = Number(fatSrc.vDesc ?? fatSrc.valor_desconto ?? 0);
        const vLiq = Number(fatSrc.vLiq ?? fatSrc.valor_liquido ?? (vOrig - vDesc));
        const fat = {
          nFat: String(fatSrc.nFat ?? fatSrc.numero ?? nfe.numero).slice(-60),
          vOrig: vOrig.toFixed(2),
          vDesc: vDesc.toFixed(2),
          vLiq: vLiq.toFixed(2),
        };
        // formato múltiplo p/ compat. NFePHP / PHP legado
        const dupObj = Object.fromEntries(dupList.map((d: any, i: number) => [String(i + 1), d]));
        cobrancaPayload = {
          fat,
          dup: dupList,
          duplicatas: dupObj,
          fatura: fat,
        };
      }


      // ===== Blocos adicionais (ide extras, entrega, transp, infAdic, infRespTec) =====
      const payloadEntrada = nfe.payload_entrada || {};

      // --- tpNF: prioridade 1) payload_entrada.tp_nf/tpNF, 2) nfe.tp_nf, 3) derivar do CFOP ---
      const itensParaDerivacao = Object.values(itensObj).map((it: any) => ({ cfop: it.cfop }));
      const { tpNF: tpNFDerivado, erro: erroCfop } = derivarTpNF(itensParaDerivacao);
      if (erroCfop) {
        await supabase.from('nfe').update({
          status: 'rejeitada',
          erro_processamento: erroCfop,
          motivo_retorno: erroCfop,
        }).eq('id', nfeId);
        return errorResponse(erroCfop, { httpStatus: 400 });
      }

      const tpNFExplicito =
        payloadEntrada.tp_nf !== undefined && payloadEntrada.tp_nf !== null
          ? Number(payloadEntrada.tp_nf)
          : payloadEntrada.tpNF !== undefined && payloadEntrada.tpNF !== null
            ? Number(payloadEntrada.tpNF)
            : null;
      const tpNFBanco = nfe.tp_nf != null ? Number(nfe.tp_nf) : null;
      const tpNF = tpNFExplicito !== null ? tpNFExplicito : (tpNFBanco !== null ? tpNFBanco : tpNFDerivado!);
      if (tpNFExplicito !== null && tpNFDerivado !== null && tpNFExplicito !== tpNFDerivado) {
        console.warn(`[fiscal-api] NF-e ${nfe.numero}: tpNF explicito (${tpNFExplicito}) diverge do CFOP (${tpNFDerivado}); respeitando valor do integrador`);
      }
      console.log(`[fiscal-api] NF-e ${nfe.numero}: tpNF=${tpNF} (explicito=${tpNFExplicito}, banco=${tpNFBanco}, derivado=${tpNFDerivado})`);

      // --- idDest: derivar da UF emitente vs destinatário se não informado ---
      let idDest = nfe.id_dest != null ? Number(nfe.id_dest) : null;
      if (idDest == null && payloadEntrada.idDest != null) idDest = Number(payloadEntrada.idDest);
      if (idDest == null) {
        const ufEmit = String(empresa.uf || '').toUpperCase();
        const ufDest = String(nfe.dest_uf || '').toUpperCase();
        if (!ufDest || ufDest === 'EX') idDest = 3; // Exterior
        else if (ufEmit && ufDest && ufEmit !== ufDest) idDest = 2; // Interestadual
        else idDest = 1; // Interna
        console.log(`[fiscal-api] NF-e ${nfe.numero}: idDest derivado=${idDest} (${ufEmit} vs ${ufDest})`);
      }

      // ide opcionais
      const ideExtras: any = {};
      // Data de emissão retroativa: só envia dhEmi quando o cliente informou explicitamente
      const { dhEmi: dhEmiClienteNfe, dhSaiEnt: dhSaiEntClienteNfe } = extrairDatasClienteFiscal(payloadEntrada);
      if (dhEmiClienteNfe) {
        ideExtras.dhEmi = dhEmiClienteNfe;
        ideExtras.dh_emi = dhEmiClienteNfe;
        ideExtras.data_emissao = dhEmiClienteNfe;
      }
      const dhSaiEntFinal = dhSaiEntClienteNfe || (nfe.dh_sai_ent ? toSaoPauloIsoFiscal(nfe.dh_sai_ent) : null);
      if (dhSaiEntFinal) {
        ideExtras.dhSaiEnt = dhSaiEntFinal;
        ideExtras.dh_sai_ent = dhSaiEntFinal;
      }

      ideExtras.idDest = idDest;
      if (nfe.ind_final != null) ideExtras.indFinal = nfe.ind_final;
      if (nfe.ind_pres != null) ideExtras.indPres = nfe.ind_pres;
      ideExtras.tpNF = tpNF;
      ideExtras.tp_nf = tpNF;
      ideExtras.tipo = tpNF;
      ideExtras.TPNF = tpNF;
      // natOp (B02) — usa valor persistido; PHP só lê de $nota->natOp
      const _natOpResolved = String(
        payloadEntrada.natOp || payloadEntrada.natureza_operacao || nfe.natureza_operacao || 'VENDA'
      ).slice(0, 60);
      ideExtras.natOp = _natOpResolved;
      ideExtras.natureza_operacao = _natOpResolved;
      Object.assign(ideExtras, payloadEntrada.ide || {});
      // Garante que tpNF do payload_entrada.ide não sobreponha se vier nulo/errado
      if (payloadEntrada.ide?.tpNF == null && payloadEntrada.ide?.tp_nf == null) {
        ideExtras.tpNF = tpNF;
        ideExtras.tp_nf = tpNF;
        ideExtras.tipo = tpNF;
        ideExtras.TPNF = tpNF;
      }
      // Garante natOp mesmo se payloadEntrada.ide veio vazio
      if (!ideExtras.natOp) ideExtras.natOp = _natOpResolved;
      console.log(`[fiscal-api] NF-e ${nfe.numero}: natOp="${_natOpResolved}"`);

      // Endereço de entrega (quando diferente do destinatário) — aceita aliases ERP
      const entregaSrc = nfe.entrega || payloadEntrada.entrega || payloadEntrada.endereco_entrega || null;
      const _entregaHasContent = entregaSrc && (entregaSrc.logradouro || entregaSrc.xLgr || entregaSrc.municipio || entregaSrc.xMun || entregaSrc.cep || entregaSrc.CEP);
      const _entregaRawDoc = entregaSrc ? String(entregaSrc.cnpj || entregaSrc.CNPJ || entregaSrc.cpf || entregaSrc.CPF || entregaSrc.cpf_cnpj || '').replace(/\D/g, '') : '';
      const _destDocClean = String(nfe.dest_cpf_cnpj || '').replace(/\D/g, '');
      const _entregaDocFinal = _entregaRawDoc || _destDocClean;
      const entregaPayload = _entregaHasContent && _entregaDocFinal
        ? {
            ...(_entregaDocFinal.length === 14 ? { CNPJ: _entregaDocFinal } : {}),
            ...(_entregaDocFinal.length === 11 ? { CPF: _entregaDocFinal } : {}),
            xNome: entregaSrc.nome || entregaSrc.xNome || nfe.dest_nome,
            xLgr: entregaSrc.logradouro || entregaSrc.xLgr,
            nro: entregaSrc.numero || entregaSrc.nro || 'SN',
            xCpl: entregaSrc.complemento || entregaSrc.xCpl,
            xBairro: entregaSrc.bairro || entregaSrc.xBairro,
            cMun: entregaSrc.codigo_municipio || entregaSrc.cMun,
            xMun: entregaSrc.municipio || entregaSrc.xMun,
            UF: entregaSrc.uf || entregaSrc.UF,
            CEP: String(entregaSrc.cep || entregaSrc.CEP || '').replace(/\D/g, ''),
          }
        : null;

      // Transporte (transp + veicTransp + vol) — aceita aliases vindos do ERP (transportador, transportadora, flat)
      const _rootVols = Array.isArray(payloadEntrada.volumes) ? payloadEntrada.volumes : (payloadEntrada.vol ? (Array.isArray(payloadEntrada.vol) ? payloadEntrada.vol : [payloadEntrada.vol]) : null);
      const _transpBase = nfe.transporte || payloadEntrada.transporte || payloadEntrada.transp || payloadEntrada.transportador || payloadEntrada.transportadora || null;
      const transpSrc: any = _transpBase
        ? ((!_transpBase.volumes && !_transpBase.vol && _rootVols) ? { ..._transpBase, volumes: _rootVols } : _transpBase)
        : (_rootVols ? { volumes: _rootVols } : null);
      let transpPayload: any = null;
      if (transpSrc) {
        const t: any = { modFrete: String(transpSrc.modFrete ?? transpSrc.mod_frete ?? nfe.modalidade_frete ?? '9') };
        // Aceita {transportadora:{...}}, {transporta:{...}} ou estrutura plana
        const tr = transpSrc.transportadora || transpSrc.transporta || (
          (transpSrc.cnpj || transpSrc.CNPJ || transpSrc.cpf || transpSrc.CPF || transpSrc.cnpj_cpf || transpSrc.razao_social || transpSrc.nome || transpSrc.xNome)
            ? transpSrc
            : null
        );
        if (tr) {
          const trDoc = String(tr.cnpj || tr.CNPJ || tr.cpf || tr.CPF || tr.cnpj_cpf || '').replace(/\D/g, '');
          t.transporta = {
            ...(trDoc.length === 14 ? { CNPJ: trDoc } : {}),
            ...(trDoc.length === 11 ? { CPF: trDoc } : {}),
            xNome: tr.razao_social || tr.nome || tr.xNome,
            ...(tr.ie || tr.IE || tr.inscricao_estadual ? { IE: String(tr.ie || tr.IE || tr.inscricao_estadual).replace(/\D/g, '') } : {}),
            xEnder: tr.endereco || tr.xEnder,
            xMun: tr.municipio || tr.cidade || tr.xMun,
            UF: tr.uf || tr.UF,
          };
        }
        // Veículo — aninhado {veiculo:{}} ou flat (placa_veiculo, uf_veiculo, rntc)
        const veic = transpSrc.veiculo || transpSrc.veicTransp || (
          (transpSrc.placa || transpSrc.placa_veiculo)
            ? { placa: transpSrc.placa || transpSrc.placa_veiculo, uf: transpSrc.uf_veiculo || transpSrc.uf, rntc: transpSrc.rntc || transpSrc.RNTC }
            : null
        );
        if (veic?.placa) {
          t.veicTransp = {
            placa: String(veic.placa).replace(/[^A-Z0-9]/gi, '').toUpperCase(),
            UF: veic.uf || veic.UF,
            ...(veic.rntc || veic.RNTC ? { RNTC: veic.rntc || veic.RNTC } : {}),
          };
        }
        const vols = Array.isArray(transpSrc.volumes) ? transpSrc.volumes : (Array.isArray(transpSrc.vol) ? transpSrc.vol : (transpSrc.vol ? [transpSrc.vol] : []));
        if (vols.length) {
          t.vol = vols.map((v: any) => {
            const q = v.qVol ?? v.q_vol ?? v.quantidade;
            const n = v.nVol ?? v.n_vol ?? v.numeracao;
            const pl = v.pesoL ?? v.peso_l ?? v.peso_liquido;
            const pb = v.pesoB ?? v.peso_b ?? v.peso_bruto;
            const esp = v.esp ?? v.especie;
            return {
              ...(q ? { qVol: q } : {}),
              ...(esp ? { esp } : {}),
              ...(v.marca ? { marca: v.marca } : {}),
              ...(n ? { nVol: n } : {}),
              ...(pl ? { pesoL: Number(pl).toFixed(3) } : {}),
              ...(pb ? { pesoB: Number(pb).toFixed(3) } : {}),
            };
          });
        }
        transpPayload = t;
      }

      // Informações adicionais — aceita vários aliases comuns do ERP
      const infAdicPayload: any = {};
      // Cada candidato vira TEXTO; objeto vazio ({}), que antes virava "[object Object]", e ignorado e vale o proximo candidato.
      const _infCpl = [
        nfe.inf_cpl,
        payloadEntrada.inf_cpl,
        payloadEntrada.infCpl,
        payloadEntrada.informacoes_complementares,
        payloadEntrada.informacoes_adicionais_contribuinte,
        payloadEntrada.informacoes_adicionais,
        payloadEntrada.info_adicional,
        payloadEntrada.observacoes,
      ].map((c) => textoInfAdicional(c)).find((s) => s !== '') || null;
      const _infAdFisco = [
        nfe.inf_ad_fisco,
        payloadEntrada.inf_ad_fisco,
        payloadEntrada.infAdFisco,
        payloadEntrada.informacoes_adicionais_fisco,
        (payloadEntrada.informacoes_adicionais as any)?.fisco,
      ].map((c) => textoInfAdicional(c, ['fisco', 'inf_ad_fisco', 'infAdFisco', 'texto'])).find((s) => s !== '') || null;
      if (_infCpl) infAdicPayload.infCpl = String(_infCpl);
      if (_infAdFisco) infAdicPayload.infAdFisco = String(_infAdFisco);

      // Responsável Técnico (RS exige) — nota > empresa > payload
      const rtSrc = nfe.resp_tec || payloadEntrada.resp_tec || payloadEntrada.infRespTec || (
        empresa.resp_tec_cnpj ? {
          cnpj: empresa.resp_tec_cnpj,
          contato: empresa.resp_tec_contato,
          email: empresa.resp_tec_email,
          fone: empresa.resp_tec_fone,
          id_csrt: empresa.resp_tec_id_csrt,
          csrt: empresa.resp_tec_csrt,
        } : null
      );
      const respTecPayload = rtSrc && (rtSrc.cnpj || rtSrc.CNPJ) ? {
        CNPJ: (rtSrc.cnpj || rtSrc.CNPJ).replace(/\D/g, ''),
        xContato: (rtSrc.contato || rtSrc.xContato || '').toString().slice(0, 60),
        email: rtSrc.email,
        fone: (rtSrc.fone || rtSrc.telefone || '').toString().replace(/\D/g, ''),
        ...((rtSrc.idCSRT || rtSrc.id_csrt) && (rtSrc.CSRT || rtSrc.csrt) ? { idCSRT: String(rtSrc.idCSRT || rtSrc.id_csrt), CSRT: String(rtSrc.CSRT || rtSrc.csrt) } : {}),
      } : null;

      const cNFEstavelNfe = cNFDeterministico(nfe.id, nfe.numero, nfe.serie);
      const payload: any = {
        api_key: empresa.api_key_fiscal,
        ind_sinc: 1,
        modelo: 55,
        cNF: cNFEstavelNfe,
        ...(dhEmiClienteNfe ? { dhEmi: dhEmiClienteNfe, dh_emi: dhEmiClienteNfe, data_emissao: dhEmiClienteNfe } : {}),
        ...(dhSaiEntFinal ? { dhSaiEnt: dhSaiEntFinal, dh_sai_ent: dhSaiEntFinal } : {}),

        tipo_pessoa: isPF ? 'PF' : 'PJ',
        crt: empresaCRT,
        CRT: empresaCRT,
        regime_tributario: empresa.regime_tributario,
        cMun: empresa.codigo_municipio || '',
        xMun: empresa.municipio || '',
        codigo_municipio: empresa.codigo_municipio || '',
        municipio: empresa.municipio || '',
        nota: {
          cNF: cNFEstavelNfe,
          numero: parseInt(nfe.numero, 10).toString(),
          serie: parseInt(nfe.serie, 10).toString(),
          crt: empresaCRT,
          CRT: empresaCRT,
          valor_total: nfe.valor_total,
          // vProd em <total> = somatório de vProd dos itens (SEFAZ regra W16/528)
          valor_total_produtos: Number(nfe.valor_produtos ?? Object.values(itensObj).reduce((s: number, it: any) => s + (Number(it.valor_total) || 0), 0)),
          valor_produtos: Number(nfe.valor_produtos ?? Object.values(itensObj).reduce((s: number, it: any) => s + (Number(it.valor_total) || 0), 0)),
          vProd: Number(nfe.valor_produtos ?? Object.values(itensObj).reduce((s: number, it: any) => s + (Number(it.valor_total) || 0), 0)),
          // Componentes do vNF em nota-level (PHP lê $nota->valor_frete/seguro/desconto/outras).
          // Sem esses campos o PHP zera vFrete/vSeg/vDesc/vOutro no <ICMSTot> e SEFAZ rejeita 610.
          valor_frete: Number(nfe.valor_frete || 0),
          valor_seguro: Number(nfe.valor_seguro || 0),
          valor_desconto: Number(nfe.valor_desconto || 0),
          valor_outras_despesas: Number(nfe.valor_outras_despesas || 0),
          valor_ipi: Number(nfe.valor_ipi || 0),
          valor_pis: Number(nfe.valor_pis || 0),
          valor_cofins: Number(nfe.valor_cofins || 0),
          // Bloco <total><ICMSTot> explícito (NFePHP)
          // SEFAZ regra W04a/W04b: ICMSTot.vBC e vICMS são SOMATÓRIO dos itens,
          // não podem ser derivados de valor_produtos — senão diferimento (CST 51)
          // com vBC=0 nos itens dispara [531] "Total da BC ICMS difere do somatorio dos itens".
          total: {
            ICMSTot: (() => {
              const itArr = Object.values(itensObj) as any[];
              const sum = (k: string) => itArr.reduce((s, it: any) => s + (Number(it?.[k]) || 0), 0);
              const sumVBC = sum('base_calculo_icms');
              const sumVICMS = sum('valor_icms');
              const sumVICMSDeson = sum('valor_icms_desonerado');
              const sumVFCP = sum('valor_fcp');
              const sumVBCST = sum('base_calculo_icms_st');
              const sumVST = sum('valor_icms_st');
              const sumVIPI = itArr.reduce((s, it: any) => s + (Number(it?.valor_ipi ?? it?.vIPI) || 0), 0);
              const sumVPIS = sum('valor_pis');
              const sumVCOFINS = sum('valor_cofins');
              return {
                vBC: sumVBC.toFixed(2),
                vICMS: sumVICMS.toFixed(2),
                vICMSDeson: sumVICMSDeson.toFixed(2),
                vFCP: sumVFCP.toFixed(2),
                vBCST: sumVBCST.toFixed(2),
                vST: sumVST.toFixed(2),
                vFCPST: 0,
                vFCPSTRet: 0,
                vProd: Number(nfe.valor_produtos || 0).toFixed(2),
                vFrete: Number(nfe.valor_frete || 0).toFixed(2),
                vSeg: Number(nfe.valor_seguro || 0).toFixed(2),
                vDesc: Number(nfe.valor_desconto || 0).toFixed(2),
                vII: 0,
                vIPI: (Number(nfe.valor_ipi) || sumVIPI).toFixed(2),
                vIPIDevol: 0,
                vPIS: (Number(nfe.valor_pis ?? sumVPIS) || 0).toFixed(2),
                vCOFINS: (Number(nfe.valor_cofins ?? sumVCOFINS) || 0).toFixed(2),
                vOutro: Number(nfe.valor_outras_despesas || 0).toFixed(2),
                vNF: Number(nfe.valor_total || 0).toFixed(2),
                vTotTrib: 0,
              };
            })(),
          },
          natureza_operacao: nfe.natureza_operacao || 'VENDA',
          finalidade: nfe.finalidade || '1',
          chaves_referenciadas: (() => {
            const raw: any = (payloadEntrada as any).chaves_referenciadas ?? (payloadEntrada as any).chave_referenciada ?? [];
            const arr = Array.isArray(raw) ? raw : [raw];
            return arr.map((c: any) => String(c ?? '').replace(/\D/g, '')).filter((c: string) => c.length === 44);
          })(),
          modalidade_frete: nfe.modalidade_frete || '9',
          cliente: clientePayload,
          // PHP exige array (não stdClass) em fiscal_tag_ibscbs_tot — enviar como JSON array
          itens: Object.values(itensObj),
          // Pagamentos (formatos múltiplos para compat. com PHP legado/NFePHP)
          pag: nfePagBlock,
          pagamentos: nfePagObj,
          pagamento: nfePrimaryPag,
          formas_pagamento: nfePagObj,
          detPag: nfePagObj,
          tPag: nfePrimaryPag.tPag,
          vPag: nfePrimaryPag.vPag,
          forma_pagamento: nfePrimaryPag.tPag,
          ...(nfeVTroco > 0 ? { vTroco: nfeVTroco.toFixed(2), troco: nfeVTroco.toFixed(2) } : {}),
          // Cobrança / duplicatas
          ...(cobrancaPayload ? {
            cobranca: cobrancaPayload,
            cobr: cobrancaPayload,
            fatura: cobrancaPayload.fat,
            duplicatas: cobrancaPayload.duplicatas,
          } : {}),
          // Reforma Tributária
          ...(nfe.d_prev_entrega ? { dPrevEntrega: nfe.d_prev_entrega } : {}),
          ...(nfe.c_mun_fg_ibs ? { cMunFGIBS: nfe.c_mun_fg_ibs } : {}),
          ...(nfe.tp_nf_debito ? { tpNFDebito: nfe.tp_nf_debito } : {}),
          ...(nfe.tp_nf_credito ? { tpNFCredito: nfe.tp_nf_credito } : {}),
          ...(nfe.ind_intermed != null ? { indIntermed: nfe.ind_intermed } : {}),
          ...(nfe.tp_ente_gov != null ? { gCompraGov: { tpEnteGov: nfe.tp_ente_gov, tpOperGov: nfe.tp_oper_gov, pRedutor: nfe.p_redutor_gov || 0 } } : {}),
          totais_ibs_cbs: {
            vIBSUFTot: nfe.valor_ibs_uf_total || 0,
            vIBSMunTot: nfe.valor_ibs_mun_total || 0,
            vCBSTot: nfe.valor_cbs_total || 0,
            vISTot: nfe.valor_is_total || 0,
            vDifIBSUFTot: nfe.valor_dif_ibs_uf_total || 0,
            vDifIBSMunTot: nfe.valor_dif_ibs_mun_total || 0,
            vDifCBSTot: nfe.valor_dif_cbs_total || 0,
            vDevTribIBSUFTot: nfe.valor_dev_trib_ibs_uf_total || 0,
            vDevTribIBSMunTot: nfe.valor_dev_trib_ibs_mun_total || 0,
            vDevTribCBSTot: nfe.valor_dev_trib_cbs_total || 0,
          },
          // ide extras (dhSaiEnt, idDest, indFinal, indPres, tpNF)
          ...ideExtras,
          ide: ideExtras,
          // Entrega (endereço diferente do destinatário)
          ...(entregaPayload ? { entrega: entregaPayload } : {}),
          // Transporte completo
          ...(transpPayload ? { transp: transpPayload, transporte: transpPayload } : {}),
          // Informações adicionais
          ...(Object.keys(infAdicPayload).length ? { infAdic: infAdicPayload, ...infAdicPayload } : {}),
          // Responsável Técnico
          ...(respTecPayload ? { infRespTec: respTecPayload, resp_tec: respTecPayload, responsavel_tecnico: respTecPayload } : {}),
        },
        // Pagamento também no nível raiz (PHP legado lê do topo)
        pag: nfePagBlock,
        pagamentos: nfePagObj,
        pagamento: nfePrimaryPag,
        formas_pagamento: nfePagObj,
        detPag: nfePagObj,
        tPag: nfePrimaryPag.tPag,
        vPag: nfePrimaryPag.vPag,
        forma_pagamento: nfePrimaryPag.tPag,
        ...(cobrancaPayload ? {
          cobranca: cobrancaPayload,
          cobr: cobrancaPayload,
          fatura: cobrancaPayload.fat,
          duplicatas: cobrancaPayload.duplicatas,
        } : {}),
        // Blocos adicionais também no nível raiz p/ compat. PHP legado
        ...(entregaPayload ? { entrega: entregaPayload } : {}),
        ...(transpPayload ? { transp: transpPayload, transporte: transpPayload } : {}),
        ...(Object.keys(infAdicPayload).length ? { infAdic: infAdicPayload, ...infAdicPayload } : {}),
        ...(respTecPayload ? { infRespTec: respTecPayload, resp_tec: respTecPayload, responsavel_tecnico: respTecPayload } : {}),
        ...ideExtras,
        valor_total_produtos: Number(nfe.valor_produtos ?? Object.values(itensObj).reduce((s: number, it: any) => s + (Number(it.valor_total) || 0), 0)),
        valor_produtos: Number(nfe.valor_produtos ?? Object.values(itensObj).reduce((s: number, it: any) => s + (Number(it.valor_total) || 0), 0)),
        vProd: Number(nfe.valor_produtos ?? Object.values(itensObj).reduce((s: number, it: any) => s + (Number(it.valor_total) || 0), 0)),
        emitente: {
          CRT: empresaCRT,
          crt: empresaCRT,
          cMun: empresa.codigo_municipio || '',
          xMun: empresa.municipio || '',
          UF: empresa.uf || '',
          IE: ieEmitenteFiscal(empresa.inscricao_estadual),
          ...(isPF
            ? { CPF: (empresa.cpf || '').replace(/\D/g, '') }
            : { CNPJ: (empresa.cnpj || '').replace(/\D/g, '') }),
        },
        ...(nfe.xml_envio ? { xml_envio: nfe.xml_envio } : {}),
      };

      const temReformaNfe = !!(empresa as any)?.enviar_ibs_cbs && ((nfe.nfe_itens || []).some((it: any) => itemTemReformaTributaria(it))
        || Object.values(itensObj).some((it: any) => it.ibs_cbs));
      if (temReformaNfe) {
        payload.habilitar_ibs_cbs = true;
        payload.reforma_tributaria = true;
        payload.IBSCBS_habilitado = true;
        const ibsCbsItens = Object.values(itensObj).filter((it: any) => it.ibs_cbs) as any[];
        // SEFAZ rejeita [1080] se o total IBS/CBS no <total> diferir da soma dos itens NO XML.
        // O XML serializa cada vIBSUF/vIBSMun/vCBS do item com 2 casas (TDec_1302).
        // Logo o total precisa ser a soma dos valores JÁ ARREDONDADOS por item, não a soma crua.
        const r2 = (n: number) => Math.round(n * 100) / 100;
        const vBCIBSCBS = ibsCbsItens.reduce((s: number, it: any) => s + r2(Number(it.ibs_cbs?.vBC ?? it.vbc_ibs_cbs ?? it.valor_total ?? 0)), 0);
        const vIBSUF = ibsCbsItens.reduce((s: number, it: any) => s + r2(Number(it.ibs_cbs?.gIBSUF?.vIBSUF ?? it.valor_ibs_uf ?? 0)), 0);
        const vIBSMun = ibsCbsItens.reduce((s: number, it: any) => s + r2(Number(it.ibs_cbs?.gIBSMun?.vIBSMun ?? it.valor_ibs_mun ?? 0)), 0);
        const vCBS = ibsCbsItens.reduce((s: number, it: any) => s + r2(Number(it.ibs_cbs?.gCBS?.vCBS ?? it.valor_cbs ?? 0)), 0);
        const ibsTot = {
          vBCIBSCBS: r2(vBCIBSCBS),
          vIBSUF: r2(vIBSUF),
          vIBSMun: r2(vIBSMun),
          vCBS: r2(vCBS),
        };
        const ibsTotPhp = {
          vBCIBSCBS: ibsTot.vBCIBSCBS,
          vIBSUF: ibsTot.vIBSUF, vIBSUFTot: ibsTot.vIBSUF, gIBSUF_vIBSUF: ibsTot.vIBSUF,
          vIBSMun: ibsTot.vIBSMun, vIBSMunTot: ibsTot.vIBSMun, gIBSMun_vIBSMun: ibsTot.vIBSMun,
          vCBS: ibsTot.vCBS, vCBSTot: ibsTot.vCBS, gCBS_vCBS: ibsTot.vCBS,
          gIBS_vIBS: r2(ibsTot.vIBSUF + ibsTot.vIBSMun),
        };
        payload.totais_ibs_cbs = { ...payload.nota.totais_ibs_cbs, ...ibsTotPhp };
        payload.nota.totais_ibs_cbs = payload.totais_ibs_cbs;
        payload.IBSCBSTot = ibsTotPhp;
        payload.nota.IBSCBSTot = ibsTotPhp;
        if (payload.nota.total?.ICMSTot) {
          payload.nota.total.IBSCBSTot = ibsTotPhp;
        }
        const qtdIbscbs = Object.values(itensObj).filter((it: any) => it.ibs_cbs).length;
        console.log(`📋 Reforma tributária: ${qtdIbscbs}/${Object.keys(itensObj).length} itens com ibs_cbs → api2`);
      }

      // PF: pad CPF to 14 digits for access key generation
      if (isPF) {
        const cpfClean = (empresa.cpf || '').replace(/\D/g, '');
        payload.cnpj = cpfClean.padStart(14, '0');
        payload.cpf = cpfClean;
        payload.tipo_pessoa = 'PF';
      } else {
        payload.cnpj = (empresa.cnpj || '').replace(/\D/g, '');
      }

      // Always include certificate
      if (certificate) {
        payload.certificado = {
          pfx_base64: certificate.base64,
          senha: certificate.senha,
        };
      }

      console.log(`📡 Emitting NF-e ${nfe.numero} via fiscal API (modelo 55, ${isPF ? 'PF' : 'PJ'})...`);
      console.log(`💰 vProd=${payload.nota.valor_total_produtos} vNF=${payload.nota.valor_total} total.ICMSTot.vProd=${payload.nota.total?.ICMSTot?.vProd}`);

      const emitUrl = `${FISCAL_API_BASE_URL}/nfe/emitir?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`;

      // ===== Modo reconstrução: remonta/assina o XML e anexa o protocolo já autorizado =====
      if (reconstruirXml) {
        const chaveRec = String(nfe.chave_acesso || '').replace(/\D/g, '');
        if (chaveRec.length !== 44 || !nfe.protocolo) {
          return new Response(
            JSON.stringify({ error: 'Reconstrução exige chave de acesso (44 dígitos) e protocolo de autorização' }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
          );
        }
        const cNFRec = chaveRec.substring(35, 43);
        payload.apenas_xml = true;
        payload.reconstruir_xml = true;
        payload.protocolo = nfe.protocolo;
        payload.data_autorizacao = nfe.data_autorizacao || nfe.data_emissao;
        payload.ambiente = nfe.ambiente;
        payload.cNF = cNFRec;
        payload.nota.cNF = cNFRec;
        // dhEmi precisa do formato exigido pelo schema (sem microssegundos, offset -03:00)
        const dhBase = new Date(String(payload.nota.dhEmi || nfe.data_emissao));
        const dhLocal = new Date(dhBase.getTime() - 3 * 60 * 60 * 1000);
        payload.nota.dhEmi = `${dhLocal.toISOString().slice(0, 19)}-03:00`;
        payload.dhEmi = payload.nota.dhEmi;

        const { response: rResp, data: rData, text: rText } = await postWithRetry(emitUrl, payload, {
          maxAttempts: 3,
          label: `NF-e ${nfe.numero} reconstruir_xml`,
        });
        const xmlRec = normalizeFiscalXml(rData?.xml || rData?.xml_retorno || '');
        if (!rResp.ok || !xmlRec) {
          return new Response(
            JSON.stringify({ error: rData?.erro || rData?.error || 'Falha ao reconstruir XML', details: rText?.substring(0, 500) }),
            { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
          );
        }
        const chaveGerada = extractChaveNfeFromXml(xmlRec);
        if (chaveGerada !== chaveRec) {
          return new Response(
            JSON.stringify({
              error: 'XML reconstruído não confere com a chave autorizada',
              chave_esperada: chaveRec,
              chave_gerada: chaveGerada,
            }),
            { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
          );
        }
        await supabase.from('nfe').update({ xml_retorno: xmlRec }).eq('id', nfeId);
        return new Response(
          JSON.stringify({ success: true, reconstruido: true, chave_acesso: chaveRec }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }


      let { response, text: responseText, data: responseDataParsed } = await postWithRetry(
        emitUrl,
        payload,
        {
          maxAttempts: 5,
          label: `NF-e ${nfe.numero} emit`,
          headers: {
            'X-Api-Key': empresa.api_key_fiscal,
            'Authorization': `Bearer ${empresa.api_key_fiscal}`,
          },
        },
      );
      console.log(`📡 NF-e emit response (status ${response.status}):`, responseText.substring(0, 500));

      let responseData: any = responseDataParsed;
      try {
        if (!responseData && responseText) responseData = JSON.parse(responseText);
      } catch {
        await supabase.from('nfe').update({
          status: 'rejeitada',
          erro_processamento: `API fiscal retornou resposta inválida (status ${response.status})`,
          motivo_retorno: responseText.substring(0, 500),
        }).eq('id', nfeId);
        await notificarWebhookNfe(supabase, nfeId, 'nfe.rejeitada');

        return new Response(
          JSON.stringify({ error: 'API fiscal retornou resposta inválida', details: responseText.substring(0, 300) }),
          { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // ---- Rejeição 703 (data/hora de emissão no futuro): reajusta dhEmi para agora e retransmite 1x ----
      const cStat703 = String(responseData?.cStat || responseData?.codigo_retorno || '') === '703'
        || /\b703\b/.test(String(responseData?.erro || responseData?.error || responseData?.xMotivo || ''));
      if (cStat703) {
        const dhAgora = isoSaoPauloFiscal(new Date(Date.now() - 60 * 1000));
        console.log(`⏱️ NF-e ${nfe.numero}: rejeição 703 — reajustando dhEmi para ${dhAgora} e retransmitindo`);
        payload.dhEmi = dhAgora;
        payload.dh_emi = dhAgora;
        payload.data_emissao = dhAgora;
        if (payload.nota) payload.nota.dhEmi = dhAgora;
        if (payload.ide) { payload.ide.dhEmi = dhAgora; payload.ide.dh_emi = dhAgora; }
        await supabase.from('nfe').update({ data_emissao: dhAgora }).eq('id', nfeId);

        const retry = await postWithRetry(emitUrl, payload, {
          maxAttempts: 3,
          label: `NF-e ${nfe.numero} emit (retry 703)`,
          headers: {
            'X-Api-Key': empresa.api_key_fiscal,
            'Authorization': `Bearer ${empresa.api_key_fiscal}`,
          },
        });
        response = retry.response;
        responseText = retry.text;
        responseData = retry.data;
        try {
          if (!responseData && responseText) responseData = JSON.parse(responseText);
        } catch { /* tratado abaixo pelo fluxo normal */ }
        console.log(`📡 NF-e emit retry 703 (status ${response.status}):`, (responseText || '').substring(0, 500));
      }


      // ---- Recuperação automática de duplicidade [539] ----
      const nfeFalhou = !response.ok
        || String(responseData?.status || '') === 'rejeitada'
        || String(responseData?.cStat || responseData?.codigo_retorno || '') === '539';
      if (nfeFalhou && respostaIndicaDuplicidade(responseData)) {
        const rec = await recuperarDuplicidade539({
          empresaApiKey: empresa.api_key_fiscal,
          uf: empresa.uf,
          cpfCnpj: (empresa.cnpj || (empresa as any).cpf || '').replace(/\D/g, ''),
          modelo: '55',
          numero: nfe.numero,
          serie: nfe.serie,
          dataEmissao: nfe.data_emissao,
          tpEmis: 1,
          cNF: cNFEstavelNfe,
          chaveConhecida: nfe.chave_acesso || '',
          respostaErro: responseData,
          label: `NF-e ${nfe.numero}`,
        });
        if (rec) {
          await supabase.from('nfe').update(rec.updateData).eq('id', nfeId);
          await resolverDuplicatasNfeInternas(supabase, nfe.empresa_id, nfeId, nfe.numero, nfe.serie, 'autorizada');
          return new Response(
            JSON.stringify({ success: true, recuperada_539: true, data: { ...rec.updateData, id: nfeId } }),
            { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
          );
        }
      }

      if (!response.ok && respostaIndicaSefazIndisponivel(responseData)) {
        // SEFAZ fora do ar: nao rejeita a nota. Fica pendente e a fila (process-nfe-queue) reenvia sozinha.
        const msgIndisp = 'SEFAZ indisponível no momento — a nota será reenviada automaticamente quando ela voltar.';
        await supabase.from('nfe').update({
          status: 'pendente',
          erro_processamento: msgIndisp,
        }).eq('id', nfeId).neq('status', 'autorizada');
        return new Response(
          JSON.stringify({ success: false, sefaz_indisponivel: true, error: msgIndisp, data: { id: nfeId, status: 'pendente' } }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }

      if (!response.ok) {
        const txtErro = String(responseData?.erro || responseData?.error || responseData?.xMotivo || '');
        const cStatErro = String(responseData?.cStat || responseData?.codigo_retorno || '');
        if (cStatErro === '208' || /\[?208\]?\s*-?\s*Rejei[cç][aã]o:\s*CNPJ do destinat/i.test(txtErro)) {
          const p: any = payload || {};
          const destDoc = String(
            p?.dest?.CNPJ || p?.dest?.CPF || p?.dest?.cnpj || p?.dest?.cpf ||
            p?.destinatario?.cnpj || p?.destinatario?.cpf || p?.destinatario?.cpf_cnpj ||
            p?.cliente?.cnpj || p?.cliente?.cpf || p?.cliente?.cpf_cnpj || ''
          ).replace(/\D/g, '');
          const msg208 = `Rejeição 208: CNPJ do destinatário inválido${destDoc ? ` (enviado: ${destDoc})` : ''}. Corrija o CNPJ do destinatário e reenvie.`;
          await supabase.from('nfe').update({
            status: 'rejeitada',
            codigo_retorno: '208',
            motivo_retorno: msg208,
            erro_processamento: msg208,
            chave_acesso: null,
            protocolo: null,
          }).eq('id', nfeId);
          await notificarWebhookNfe(supabase, nfeId, 'nfe.rejeitada');
          return new Response(
            JSON.stringify({ success: false, error: msg208, code: 'SEFAZ_208', cStat: '208', xMotivo: txtErro || 'CNPJ do destinatario invalido', dest_documento: destDoc || null }),
            { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
          );
        }
        await supabase.from('nfe').update({
          status: 'rejeitada',
          erro_processamento: responseData.error || responseData.erro || responseData.xMotivo || 'Erro na API fiscal',
          motivo_retorno: JSON.stringify(responseData),
        }).eq('id', nfeId);
        await notificarWebhookNfe(supabase, nfeId, 'nfe.rejeitada');

        return errorResponse(
          friendlySefazError(responseData, { acao: 'emitir' }),
          { details: responseData, sefaz: String(responseData?.erro || responseData?.xMotivo || '') }
        );
      }

      // Success - update NF-e
      const updateData = buildNfUpdateData(responseData);

      const xmlProductNames = extractXmlProductNames(updateData.xml_retorno || responseData?.xml_retorno || responseData?.xml || responseData?.nfeProc);
      const expectedProductNames = Object.values(itensObj).map((it: any) => String(it.xProd || it.descricao || '').trim()).filter(Boolean);
      const forbiddenTestProductPattern = new RegExp(['produto', 'teste'].join('\\s*'), 'i');
      const xmlHasProdutoTeste = xmlProductNames.some((name) => forbiddenTestProductPattern.test(name));
      const xmlMissingExpectedItems = expectedProductNames.length > 0
        && !expectedProductNames.every((expected) => xmlProductNames.some((actual) => actual === expected));
      if (xmlHasProdutoTeste || xmlMissingExpectedItems) {
        await supabase.from('nfe').update({
          status: 'rejeitada',
          erro_processamento: 'Bloqueio de segurança: XML autorizado retornou itens divergentes do payload original',
          motivo_retorno: JSON.stringify({ expectedProductNames, xmlProductNames }),
        }).eq('id', nfeId);
        await notificarWebhookNfe(supabase, nfeId, 'nfe.rejeitada');
        return new Response(
          JSON.stringify({ error: 'XML autorizado divergente dos itens originais; emissão bloqueada', expectedProductNames, xmlProductNames }),
          { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Extract data_autorizacao from XML if not present
      let xmlAutorizadoStr = '';
      if (updateData.xml_retorno) {
        try {
          let xmlStr = updateData.xml_retorno;
          if (!xmlStr.startsWith('<')) xmlStr = atob(xmlStr);
          xmlAutorizadoStr = xmlStr;
          if (!updateData.data_autorizacao) {
            const dhMatch = xmlStr.match(/<dhRecbto>(.*?)<\/dhRecbto>/);
            if (dhMatch) updateData.data_autorizacao = dhMatch[1];
          }
        } catch {}
      }

      const temReformaNfePos = !!(empresa as any)?.enviar_ibs_cbs && (nfe.nfe_itens || []).some((it: any) => itemTemReformaTributaria(it));
      if (updateData.status === 'autorizada') {
        const chaveConfirmacao = String(updateData.chave_acesso || '').replace(/\D/g, '');
        if (chaveConfirmacao.length !== 44) {
          updateData.status = 'processando';
          updateData.erro_processamento = 'API fiscal retornou autorização sem chave de acesso válida; aguardando confirmação SEFAZ';
        } else {
          const cNfMatch = xmlAutorizadoStr.match(/<cNF>(\d+)<\/cNF>/i);
          const consultaPayload = {
            chave: chaveConfirmacao,
            numero: nfe.numero,
            serie: nfe.serie,
            dhEmi: payloadEntrada.dhEmi || nfe.data_emissao,
            ...(cNfMatch ? { cNF: cNfMatch[1] } : {}),
            ...(xmlAutorizadoStr ? { xml_envio: xmlAutorizadoStr } : {}),
          };
          const consultUrl = `${FISCAL_API_BASE_URL}/nfe/consulta-chave?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`;
          const { response: consultaResponse, data: consultaData } = await postWithRetry(consultUrl, consultaPayload, {
            maxAttempts: 5,
            label: `NF-e ${nfe.numero} pós-emissão consulta SEFAZ`,
          });
          const cStatConsulta = String(consultaData?.cStat || consultaData?.codigo_retorno || '');
          const statusConsulta = String(consultaData?.status || '');
          if (!consultaResponse.ok || (cStatConsulta !== '100' && statusConsulta !== 'autorizada')) {
            updateData.status = 'processando';
            updateData.codigo_retorno = cStatConsulta || updateData.codigo_retorno || null;
            updateData.motivo_retorno = consultaData?.xMotivo || consultaData?.motivo_retorno || consultaData?.erro || consultaData?.error || 'Autorização não confirmada na consulta SEFAZ';
            updateData.erro_processamento = `Autorização local não confirmada na SEFAZ: ${updateData.motivo_retorno}`;
          } else {
            const consultaUpdate = buildNfUpdateData(consultaData);
            if (consultaUpdate.xml_retorno && !xmlContemNfeCompleta(consultaUpdate.xml_retorno)) {
              delete consultaUpdate.xml_retorno;
            }
            Object.assign(updateData, consultaUpdate, {
              status: 'autorizada',
              codigo_retorno: cStatConsulta || consultaUpdate.codigo_retorno || '100',
              motivo_retorno: consultaData?.xMotivo || consultaData?.motivo_retorno || consultaUpdate.motivo_retorno || 'Autorizado o uso da NF-e',
              erro_processamento: null,
            });
          }
        }
      }
      let reformaAusenteNoXml = false;
      if (temReformaNfePos && updateData.status === 'autorizada' && xmlAutorizadoStr && !xmlAutorizadoTemIbscbs(xmlAutorizadoStr)) {
        const aviso = 'XML autorizado pela SEFAZ sem grupo IBSCBS — atualize o gerador XML em api2.agilizeerp.com.br (PHP).';
        console.warn(`⚠️ NF-e ${nfe.numero}: ${aviso}`);
        updateData.erro_processamento = aviso;
        reformaAusenteNoXml = true;
      }

      const { error: updateError } = await supabase.from('nfe').update(updateData).eq('id', nfeId);
      if (updateError) {
        console.error('❌ Erro ao atualizar NF-e pós-emissão:', updateError);
        return new Response(
          JSON.stringify({ error: 'Falha ao gravar retorno confirmado da NF-e', details: updateError.message }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      await supabase.rpc('registrar_log', {
        p_empresa_id: nfe.empresa_id,
        p_nfce_id: nfeId,
        p_token_api_id: nfe.token_api_id || empresa.id,
        p_tipo: 'sucesso',
        p_categoria: 'emissao',
        p_mensagem: `NF-e ${nfe.numero} ${updateData.status} via API fiscal`,
        p_detalhes: { protocolo: updateData.protocolo, chave_acesso: updateData.chave_acesso, tipo: 'nfe' },
      });

      // Webhook
      try {
        const nfeEvento = updateData.status === 'autorizada' ? 'nfe.autorizada' :
                         updateData.status === 'rejeitada' ? 'nfe.rejeitada' :
                         updateData.status === 'denegada' ? 'nfe.denegada' : null;
        if (nfeEvento) {
          await supabase.functions.invoke('send-webhook', { body: { nfe_id: nfeId, evento: nfeEvento } });
        }
      } catch {}

      return new Response(
        JSON.stringify({
          success: true,
          data: { ...updateData, id: nfeId },
          ...(reformaAusenteNoXml ? {
            warning: 'XML autorizado sem IBSCBS. Ajuste api2 (PHP) para gerar Reforma Tributária.',
            reforma_ausente_no_xml: true,
          } : {}),
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // ========================================================================
    // ACTION: sweep_539 — rede de segurança: varre documentos rejeitados por
    // duplicidade nas últimas N horas (padrão 48h) e recupera os que já estão
    // autorizados na SEFAZ.
    // ========================================================================
    if (action === 'sweep_539') {
      const horas = Number(body?.horas || 48);
      const desde = new Date(Date.now() - horas * 3600_000).toISOString();
      const resultados: any[] = [];

      for (const tabela of ['nfce', 'nfe'] as const) {
        const { data: docs } = await supabase
          .from(tabela)
          .select('id, empresa_id, numero, serie, data_emissao, chave_acesso, motivo_retorno, erro_processamento' + (tabela === 'nfce' ? ', tp_emis' : ''))
          .eq('status', 'rejeitada')
          .gte('created_at', desde)
          .limit(200);

        for (const doc of (docs || [])) {
          const msg = `${(doc as any).motivo_retorno || ''} ${(doc as any).erro_processamento || ''}`;
          if (!/539|duplicid/i.test(msg)) continue;

          const { data: empresa } = await supabase
            .from('empresas')
            .select('id, uf, cnpj, cpf, api_key_fiscal')
            .eq('id', (doc as any).empresa_id)
            .maybeSingle();
          if (!empresa?.api_key_fiscal) continue;

          const rec = await recuperarDuplicidade539({
            empresaApiKey: (empresa as any).api_key_fiscal,
            uf: (empresa as any).uf,
            cpfCnpj: ((empresa as any).cnpj || (empresa as any).cpf || '').replace(/\D/g, ''),
            modelo: tabela === 'nfce' ? '65' : '55',
            numero: (doc as any).numero,
            serie: (doc as any).serie,
            dataEmissao: (doc as any).data_emissao,
            tpEmis: Number((doc as any).tp_emis || 1),
            cNF: '',
            chaveConhecida: (doc as any).chave_acesso || '',
            respostaErro: { xMotivo: msg },
            label: `${tabela.toUpperCase()} ${(doc as any).numero}`,
          });

          if (rec) {
            await supabase.from(tabela).update(rec.updateData).eq('id', (doc as any).id)
              .neq('status', 'cancelada').neq('status', 'abortada');
            resultados.push({ tabela, id: (doc as any).id, numero: (doc as any).numero, recuperada: true, chave: rec.chave });
            try {
              await supabase.functions.invoke('send-webhook', {
                body: tabela === 'nfce'
                  ? { nfce_id: (doc as any).id, evento: 'nfce.autorizada' }
                  : { nfe_id: (doc as any).id, evento: 'nfe.autorizada' },
              });
            } catch { /* webhook é best-effort */ }
          }
        }
      }

      // --- Transporte (MDF-e 58, CT-e 57/67): consulta direta pela chave ---
      for (const tabela of ['mdfe', 'cte'] as const) {
        const { data: docs } = await supabase
          .from(tabela)
          .select('id, empresa_id, numero, serie, chave_acesso, motivo_retorno, erro_processamento')
          .eq('status', 'rejeitada')
          .gte('created_at', desde)
          .not('chave_acesso', 'is', null)
          .limit(100);

        for (const doc of (docs || []) as any[]) {
          const msg = `${doc.motivo_retorno || ''} ${doc.erro_processamento || ''}`;
          if (!/539|duplicid/i.test(msg)) continue;

          const { data: empresa } = await supabase
            .from('empresas').select('api_key_fiscal').eq('id', doc.empresa_id).maybeSingle();
          if (!empresa?.api_key_fiscal) continue;

          const rota = tabela === 'mdfe' ? '/mdfe/consulta-chave' : '/cte/consultar';
          try {
            const resp = await fetch(`${FISCAL_API_BASE_URL}${rota}?api_key=${encodeURIComponent((empresa as any).api_key_fiscal)}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chave: doc.chave_acesso }),
            });
            const json: any = await resp.json().catch(() => ({}));
            const dados = json?.data ?? json;
            const xml = dados?.xml_retorno ? atob(String(dados.xml_retorno)) : '';
            const cStat = String(dados?.cStat || xml.match(/<cStat>(\d+)<\/cStat>/)?.[1] || '');
            const prot = String(dados?.protocolo || xml.match(/<nProt>(\d+)<\/nProt>/)?.[1] || '');
            if (['100', '132', '135'].includes(cStat) && prot) {
              await supabase.from(tabela).update({
                status: 'autorizada',
                protocolo: prot,
                codigo_retorno: cStat,
                motivo_retorno: 'Autorizado o uso (recuperado por varredura de duplicidade)',
                data_autorizacao: new Date().toISOString(),
                xml_retorno: xml || null,
                erro_processamento: null,
              }).eq('id', doc.id).neq('status', 'cancelada');
              resultados.push({ tabela, id: doc.id, numero: doc.numero, recuperada: true, chave: doc.chave_acesso });
            }
          } catch (e) {
            console.warn(`sweep_539 ${tabela} ${doc.numero}:`, (e as Error)?.message);
          }
        }
      }

      return new Response(
        JSON.stringify({ success: true, horas, recuperadas: resultados.length, resultados }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    // ========================================================================
    // ACTION: sweep_presos — varredura preventiva de documentos travados em
    // 'pendente'/'processando' e de itens de fila órfãos, em TODOS os modelos.
    // ========================================================================
    if (action === 'sweep_presos') {
      const minutos = Number(body?.minutos || 10);
      const corte = new Date(Date.now() - minutos * 60_000).toISOString();
      const TERMINAIS = ['autorizada', 'cancelada', 'inutilizada', 'encerrada', 'denegada', 'abortada', 'rejeitada'];
      const MAPA = [
        { tabela: 'nfe',  fila: 'fila_processamento_nfe',  fk: 'nfe_id' },
        { tabela: 'nfce', fila: 'fila_processamento',      fk: 'nfce_id' },
        { tabela: 'mdfe', fila: 'fila_processamento_mdfe', fk: 'mdfe_id' },
        { tabela: 'cte',  fila: 'fila_processamento_cte',  fk: 'cte_id' },
        { tabela: 'nfse', fila: 'fila_processamento_nfse', fk: 'nfse_id' },
      ] as const;

      const resumo: any[] = [];

      for (const m of MAPA) {
        let reenfileirados = 0;
        let filaLimpa = 0;

        // 1) documentos parados sem item de fila → reenfileira
        const { data: presos } = await supabase
          .from(m.tabela)
          .select('id, status')
          .in('status', ['pendente', 'processando'])
          .lt('updated_at', corte)
          .limit(100);

        for (const d of (presos || []) as any[]) {
          const { data: naFila } = await supabase.from(m.fila).select('id').eq(m.fk, d.id).maybeSingle();
          if (naFila) continue;
          if (d.status === 'processando') {
            await supabase.from(m.tabela).update({
              status: 'pendente',
              erro_processamento: 'Processamento interrompido — reenfileirado pela varredura automática',
            }).eq('id', d.id).eq('status', 'processando');
          }
          const { error: insErr } = await supabase.from(m.fila).insert({
            [m.fk]: d.id, prioridade: 5, tentativas: 0, max_tentativas: 3,
            proximo_processamento: new Date().toISOString(),
          });
          if (!insErr) reenfileirados++;
        }

        // 2) itens de fila cujo documento já está em estado final → remove
        const { data: itens } = await supabase.from(m.fila).select(`id, ${m.fk}`).limit(500);
        for (const it of (itens || []) as any[]) {
          const { data: doc } = await supabase.from(m.tabela).select('status').eq('id', it[m.fk]).maybeSingle();
          if (!doc || TERMINAIS.includes(String((doc as any).status))) {
            await supabase.from(m.fila).delete().eq('id', it.id);
            filaLimpa++;
          }
        }

        resumo.push({ modelo: m.tabela, reenfileirados, fila_limpa: filaLimpa });
      }

      return new Response(
        JSON.stringify({ success: true, minutos, resumo }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }




    // ========================================================================
    // ACTION: inutilizar_rejeitadas_do_dia — rotina diária (00:01 Brasília).
    // Varre NF-e (55) e NFC-e (65) rejeitadas do dia anterior, confirma na
    // SEFAZ que o documento realmente não existe e inutiliza a numeração.
    // ========================================================================
    if (action === 'inutilizar_rejeitadas_do_dia') {
      const JUST_PADRAO = 'Nota nao consta na base de dados da SEFAZ';
      const dryRun = body?.dry_run === true;

      // Janela do dia em America/Sao_Paulo (UTC-3, sem horário de verão)
      let alvo = String(body?.data || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(alvo)) {
        const ontemBrt = new Date(Date.now() - 3 * 3600_000 - 24 * 3600_000);
        alvo = ontemBrt.toISOString().slice(0, 10);
      }
      const inicio = new Date(`${alvo}T00:00:00-03:00`).toISOString();
      const fim = new Date(new Date(`${alvo}T00:00:00-03:00`).getTime() + 24 * 3600_000).toISOString();

      const resumo = {
        data: alvo,
        dry_run: dryRun,
        analisadas: 0,
        inutilizadas: 0,
        recuperadas_autorizadas: 0,
        ignoradas_duplicidade: 0,
        falhas: 0,
        itens: [] as any[],
      };

      for (const tabela of ['nfe', 'nfce'] as const) {
        const modelo: '55' | '65' = tabela === 'nfce' ? '65' : '55';
        let q = supabase
          .from(tabela)
          .select('id, empresa_id, numero, serie, data_emissao, chave_acesso, motivo_retorno, erro_processamento' + (tabela === 'nfce' ? ', tp_emis' : ''))
          .eq('status', 'rejeitada')
          .gte('data_emissao', inicio)
          .lt('data_emissao', fim)
          .limit(500);
        if (empresa_id) q = q.eq('empresa_id', empresa_id);
        const { data: docs, error: docsErr } = await q;
        if (docsErr) {
          console.error(`inutilizar_rejeitadas_do_dia: erro ao listar ${tabela}:`, docsErr.message);
          continue;
        }

        for (const doc of (docs || [])) {
          const d: any = doc;
          const msg = `${d.motivo_retorno || ''} ${d.erro_processamento || ''}`;
          if (/539|duplicid/i.test(msg)) {
            resumo.ignoradas_duplicidade++;
            continue;
          }
          resumo.analisadas++;

          const { data: empresa } = await supabase
            .from('empresas')
            .select('id, uf, cnpj, cpf, api_key_fiscal')
            .eq('id', d.empresa_id)
            .maybeSingle();
          const emp: any = empresa;
          if (!emp?.api_key_fiscal) {
            resumo.falhas++;
            resumo.itens.push({ tabela, numero: d.numero, serie: d.serie, resultado: 'empresa sem api_key_fiscal' });
            continue;
          }

          // 1) Conferência na SEFAZ: se o documento existe, não pode ser inutilizado
          let existeNaSefaz = false;
          try {
            const rec = await recuperarDuplicidade539({
              empresaApiKey: emp.api_key_fiscal,
              uf: emp.uf,
              cpfCnpj: (emp.cnpj || emp.cpf || '').replace(/\D/g, ''),
              modelo,
              numero: d.numero,
              serie: d.serie,
              dataEmissao: d.data_emissao,
              tpEmis: Number(d.tp_emis || 1),
              cNF: '',
              chaveConhecida: d.chave_acesso || '',
              label: `${tabela.toUpperCase()} ${d.numero}`,
            });
            if (rec) {
              existeNaSefaz = true;
              resumo.recuperadas_autorizadas++;
              resumo.itens.push({ tabela, numero: d.numero, serie: d.serie, resultado: 'autorizada na SEFAZ — status corrigido', chave: rec.chave });
              if (!dryRun) {
                await supabase.from(tabela).update(rec.updateData).eq('id', d.id)
                  .neq('status', 'cancelada').neq('status', 'abortada');
              }
            }
          } catch (e) {
            console.warn(`Consulta SEFAZ falhou para ${tabela} ${d.numero}:`, (e as Error)?.message);
            resumo.falhas++;
            resumo.itens.push({ tabela, numero: d.numero, serie: d.serie, resultado: 'falha na consulta SEFAZ — não inutilizada' });
            continue;
          }
          if (existeNaSefaz) continue;

          if (dryRun) {
            resumo.itens.push({ tabela, numero: d.numero, serie: d.serie, resultado: 'seria inutilizada' });
            continue;
          }

          // 2) Inutiliza a numeração
          try {
            const numeroInt = parseInt(String(d.numero).replace(/\D/g, ''), 10);
            const resp = await handleInutilizar(
              supabase,
              d.empresa_id,
              d.serie,
              numeroInt,
              numeroInt,
              JUST_PADRAO,
              modelo,
            );
            const respJson = await resp.clone().json().catch(() => ({}));
            if (resp.ok && (respJson as any)?.success) {
              resumo.inutilizadas++;
              resumo.itens.push({ tabela, numero: d.numero, serie: d.serie, resultado: 'inutilizada' });
              await supabase.from(tabela).update({
                status: 'inutilizada' as any,
                motivo_retorno: JUST_PADRAO,
                codigo_retorno: '102',
                erro_processamento: null,
              }).eq('id', d.id);
            } else {
              resumo.falhas++;
              resumo.itens.push({
                tabela, numero: d.numero, serie: d.serie,
                resultado: 'falha na inutilização',
                detalhe: String((respJson as any)?.error || '').substring(0, 200),
              });
            }
          } catch (e) {
            resumo.falhas++;
            resumo.itens.push({ tabela, numero: d.numero, serie: d.serie, resultado: `erro: ${(e as Error)?.message}` });
          }
        }
      }

      // CT-e (57) e CT-e OS (67)
      {
        let qc = supabase
          .from('cte')
          .select('id, empresa_id, numero, serie, modelo, motivo_retorno, erro_processamento')
          .eq('status', 'rejeitada')
          .gte('data_emissao', inicio)
          .lt('data_emissao', fim)
          .limit(500);
        if (empresa_id) qc = qc.eq('empresa_id', empresa_id);
        const { data: ctes, error: cteErr } = await qc;
        if (cteErr) {
          console.error('inutilizar_rejeitadas_do_dia: erro ao listar cte:', cteErr.message);
        } else {
          for (const doc of (ctes || [])) {
            const d: any = doc;
            const msg = `${d.motivo_retorno || ''} ${d.erro_processamento || ''}`;
            if (/539|duplicid/i.test(msg)) {
              resumo.ignoradas_duplicidade++;
              continue;
            }
            resumo.analisadas++;
            const tabela = Number(d.modelo) === 67 ? 'cteos' : 'cte';
            const numeroInt = parseInt(String(d.numero).replace(/\D/g, ''), 10);
            if (!numeroInt) continue;
            if (dryRun) {
              resumo.itens.push({ tabela, numero: d.numero, serie: d.serie, resultado: 'seria inutilizada' });
              continue;
            }
            try {
              const resp = await handleCteInutilizar(
                supabase, d.empresa_id, d.serie, numeroInt, numeroInt,
                'CTE NAO CONSTA NA BASE DE DADOS DA SEFAZ', Number(d.modelo) || 57,
              );
              const respJson = await resp.clone().json().catch(() => ({}));
              if (resp.ok && (respJson as any)?.success) {
                resumo.inutilizadas++;
                resumo.itens.push({ tabela, numero: d.numero, serie: d.serie, resultado: 'inutilizada' });
                await supabase.from('cte').update({
                  status: 'inutilizada' as any,
                  motivo_retorno: 'CTE NAO CONSTA NA BASE DE DADOS DA SEFAZ',
                  codigo_retorno: '102',
                  erro_processamento: null,
                }).eq('id', d.id);
              } else {
                resumo.falhas++;
                resumo.itens.push({
                  tabela, numero: d.numero, serie: d.serie,
                  resultado: 'falha na inutilização',
                  detalhe: String((respJson as any)?.error || '').substring(0, 200),
                });
              }
            } catch (e) {
              resumo.falhas++;
              resumo.itens.push({ tabela, numero: d.numero, serie: d.serie, resultado: `erro: ${(e as Error)?.message}` });
            }
          }
        }
      }



      console.log(`🧹 inutilizar_rejeitadas_do_dia ${alvo}:`, JSON.stringify({ ...resumo, itens: undefined }));
      return new Response(
        JSON.stringify({ success: true, ...resumo }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    // ========================================================================


    // ACTION: consult_nfe_sefaz — consulta situação na SEFAZ e atualiza o banco
    // ========================================================================
    if (action === 'consult_nfe_sefaz') {
      const nfeId = nfe_id;
      if (!nfeId) {
        return new Response(
          JSON.stringify({ error: 'nfe_id é obrigatório' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }

      const { data: nfe, error: nfeError } = await supabase
        .from('nfe')
        .select('id, empresa_id, numero, serie, status, chave_acesso, xml_envio, xml_retorno, payload_entrada, data_emissao, motivo_retorno, erro_processamento')
        .eq('id', nfeId)
        .single();

      if (nfeError || !nfe) {
        return new Response(
          JSON.stringify({ error: 'NF-e não encontrada', details: nfeError?.message }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }

      const { empresa, error: regError } = await ensureRegistered(supabase, nfe.empresa_id);
      if (regError || !empresa?.api_key_fiscal) {
        return new Response(
          JSON.stringify({ error: regError || 'Empresa não cadastrada na API fiscal' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }

      const xmlCand = normalizeFiscalXml(nfe.xml_retorno || nfe.xml_envio || '');
      const donoNota = {
        cpfCnpj: (empresa as any)?.cnpj || (empresa as any)?.cpf || null,
        numero: nfe.numero,
        serie: nfe.serie,
        modelo: '55',
      };
      let chave = String(nfe.chave_acesso || '').replace(/\D/g, '');
      if (!chavePertenceANota(chave, donoNota)) chave = '';
      if (chave.length !== 44) {
        chave = extractChaveNfeFromXml(xmlCand);
        if (!chavePertenceANota(chave, donoNota)) chave = '';
      }
      if (chave.length !== 44) {
        chave = extractChaveNfeFromSefazMessage({
          motivo_retorno: nfe.motivo_retorno,
          erro_processamento: nfe.erro_processamento,
        });
        if (!chavePertenceANota(chave, donoNota)) chave = '';
      }

      const payloadEntrada = (nfe.payload_entrada && typeof nfe.payload_entrada === 'object')
        ? nfe.payload_entrada as Record<string, unknown>
        : {};

      const cNfMatch = xmlCand.match(/<cNF>(\d+)<\/cNF>/i);
      let consultBody: Record<string, unknown> = {
        chave: chave.length === 44 ? chave : undefined,
        numero: nfe.numero,
        serie: nfe.serie,
        dhEmi: payloadEntrada.dhEmi || nfe.data_emissao,
        ...(cNfMatch ? { cNF: cNfMatch[1] } : {}),
        ...(xmlCand ? { xml_envio: xmlCand } : {}),
      };

      const consultUrl = `${FISCAL_API_BASE_URL}/nfe/consulta-chave?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`;
      let { response, data: consultData } = await postWithRetry(consultUrl, consultBody, {
        maxAttempts: 5,
        label: 'consult_nfe_sefaz',
      });

      const chaveExistente = extractChaveNfeFromSefazMessage(consultData);
      const deveReconsultarChaveExistente = (!response.ok || String(consultData?.cStat || '') === '613')
        && chaveExistente.length === 44
        && chaveExistente !== chave
        && chavePertenceANota(chaveExistente, donoNota);
      if (deveReconsultarChaveExistente) {
        console.log(`🔎 NF-e ${nfe.numero}: consulta retornou chave existente ${chaveExistente}; reconsultando por ela`);
        consultBody = { ...consultBody, chave: chaveExistente };
        delete consultBody.xml_envio;
        ({ response, data: consultData } = await postWithRetry(consultUrl, consultBody, {
          maxAttempts: 5,
          label: 'consult_nfe_sefaz_chave_existente',
        }));
      }

      if (!response.ok) {
        const errMsg = consultData?.erro || consultData?.error || consultData?.message || 'Falha na consulta SEFAZ';
        return new Response(
          JSON.stringify({ error: errMsg, details: consultData }),
          { status: response.status >= 400 ? response.status : 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }

      const updateData = buildNfUpdateData(consultData);
      if (updateData.xml_retorno && !xmlContemNfeCompleta(updateData.xml_retorno)) {
        delete updateData.xml_retorno;
      }
      if (updateData.chave_acesso && !chavePertenceANota(String(updateData.chave_acesso), donoNota)) {
        console.warn(`⛔ NF-e ${nfe.numero}: SEFAZ devolveu chave ${updateData.chave_acesso} de outra nota — não gravada`);
        return new Response(
          JSON.stringify({ error: 'A consulta retornou a chave de outra nota (provavelmente a NF-e referenciada). Nada foi alterado.' }),
          { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }
      let reformaAusenteNoXmlConsulta = false;
      const xmlConsultaCompleto = normalizeFiscalXml(updateData.xml_retorno || nfe.xml_retorno || nfe.xml_envio || '');
      if (!!(empresa as any)?.enviar_ibs_cbs && temReformaNfeFromPayload(payloadEntrada) && updateData.status === 'autorizada') {
        if (xmlContemNfeCompleta(xmlConsultaCompleto) && !xmlAutorizadoTemIbscbs(xmlConsultaCompleto)) {
          updateData.erro_processamento = 'XML autorizado sem IBSCBS — verifique api2 (tagIBSCBS)';
          reformaAusenteNoXmlConsulta = true;
        } else {
          updateData.erro_processamento = null;
        }
      }

      const { error: updateConsultaError } = await supabase.from('nfe').update(updateData).eq('id', nfeId);
      if (updateConsultaError) {
        console.error('❌ Erro ao atualizar NF-e consultada na SEFAZ:', updateConsultaError);
        return new Response(
          JSON.stringify({ error: 'Falha ao gravar consulta da NF-e', details: updateConsultaError.message }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }
      const duplicatasResolvidas = await resolverDuplicatasNfeInternas(
        supabase,
        nfe.empresa_id,
        nfeId,
        nfe.numero,
        nfe.serie,
        updateData.status,
      );

      const { data: nfeAtualizada } = await supabase
        .from('nfe')
        .select(`
          id, numero, serie, chave_acesso, status, ambiente,
          data_emissao, valor_total, protocolo, codigo_retorno,
          motivo_retorno, data_autorizacao, external_id,
          natureza_operacao, dest_nome, dest_cpf_cnpj, created_at
        `)
        .eq('id', nfeId)
        .single();

      return new Response(
        JSON.stringify({
          success: true,
          data: nfeAtualizada,
          sefaz: {
            cStat: consultData.cStat || consultData.codigo_retorno,
            xMotivo: consultData.xMotivo || consultData.motivo_retorno,
          },
          duplicatas_resolvidas: duplicatasResolvidas,
          ...(reformaAusenteNoXmlConsulta ? {
            warning: 'XML autorizado sem IBSCBS na SEFAZ.',
            reforma_ausente_no_xml: true,
          } : {}),
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    // ========================================================================
    // ACTION: cancel_nfce
    // ========================================================================
    if (action === 'cancel_nfce') {
      return await handleCancel(supabase, 'nfce', nfce_id);
    }

    // ========================================================================
    // ACTION: cancel_nfe
    // ========================================================================
    if (action === 'cancel_nfe') {
      return await handleCancel(supabase, 'nfe', nfe_id);
    }

    // ========================================================================
    // ACTION: cce_nfe (Carta de Correção Eletrônica)
    // ========================================================================
    if (action === 'cce_nfe') {
      return await handleCCe(supabase, nfe_id, body.correcao, body.sequencia);
    }

    // ========================================================================
    // ACTION: NFS-e Nacional (SEFIN/ADN)
    // ========================================================================
    if (action === 'emit_nfse') {
      return await handleNfseEmit(supabase, ensureRegistered, body.nfse_id);
    }
    if (action === 'consult_nfse') {
      return await handleNfseConsultar(supabase, ensureRegistered, body.nfse_id);
    }
    if (action === 'cancel_nfse') {
      return await handleNfseCancelar(supabase, ensureRegistered, body.nfse_id, body.justificativa, body.motivo);
    }
    if (action === 'danfse_nfse') {
      return await handleNfseDanfse(supabase, ensureRegistered, body.nfse_id);
    }
    if (action === 'xml_nfse') {
      return await handleNfseXml(supabase, ensureRegistered, body.nfse_id);
    }
    if (action === 'status_nfse') {
      return await handleNfseStatus();
    }

    // ========================================================================
    // ACTION: emit_mdfe / encerrar_mdfe / cancel_mdfe (modelo 58)
    // ========================================================================
    if (action === 'emit_mdfe') {
      return await handleMdfeEmit(supabase, mdfe_id);
    }
    if (action === 'encerrar_mdfe') {
      return await handleMdfeEncerrar(supabase, mdfe_id, body.c_mun_descarga, body.data_encerramento);
    }
    if (action === 'cancel_mdfe') {
      return await handleMdfeCancelar(supabase, mdfe_id);
    }

    // ========================================================================
    // ACTION: CT-e (57) e CT-e OS (67)
    // ========================================================================
    if (action === 'emit_cte') {
      return await handleCteEmit(supabase, body.cte_id);
    }
    if (action === 'cancel_cte') {
      return await handleCteCancelar(supabase, body.cte_id, body.justificativa);
    }
    if (action === 'cce_cte') {
      return await handleCteCce(supabase, body.cte_id, body.correcoes || [], body.sequencia || 1);
    }
    if (action === 'dacte_cte') {
      return await handleCteDacte(supabase, body.cte_id);
    }
    if (action === 'consult_cte_sefaz') {
      return await handleCteConsultar(supabase, body.cte_id);
    }
    if (action === 'inutilizar_cte') {
      return await handleCteInutilizar(
        supabase, body.empresa_id, body.serie, body.numero_inicial, body.numero_final,
        body.justificativa, Number(body.modelo || 57),
      );
    }



    // ========================================================================
    // ACTION: inutilizar_nfe (inutilização de numeração NF-e modelo 55)
    // ========================================================================
    if (action === 'inutilizar_nfe') {
      return await handleInutilizar(
        supabase,
        empresa_id,
        body.serie,
        body.numero_inicial,
        body.numero_final ?? body.numero_inicial,
        body.justificativa,
        '55',
      );
    }

    // ACTION: inutilizar_nfce (inutilização de numeração NFC-e modelo 65)
    if (action === 'inutilizar_nfce') {
      return await handleInutilizar(
        supabase,
        empresa_id,
        body.serie,
        body.numero_inicial,
        body.numero_final ?? body.numero_inicial,
        body.justificativa,
        '65',
      );
    }

    // ========================================================================
    // ACTION: danfe_nfe — DANFE oficial (sped-da) a partir do XML autorizado
    // ========================================================================
    if (action === 'danfe_nfe') {
      if (!nfe_id) {
        return new Response(
          JSON.stringify({ error: 'nfe_id é obrigatório' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const { data: nfe } = await supabase
        .from('nfe')
        .select('id, numero, chave_acesso, xml_retorno, xml_envio, empresa_id, status, protocolo')
        .eq('id', nfe_id)
        .maybeSingle();

      if (!nfe) {
        return new Response(
          JSON.stringify({ error: 'NF-e não encontrada' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      let xml = normalizeXmlForDanfe(nfe.xml_retorno) || normalizeXmlForDanfe(nfe.xml_envio);

      if (!xml && nfe.chave_acesso) {
        const { data: empDono } = await supabase.from('empresas').select('cnpj, cpf').eq('id', nfe.empresa_id).maybeSingle();
        const docDono = (empDono as any)?.cnpj || (empDono as any)?.cpf || null;
        if (!chavePertenceANota(String(nfe.chave_acesso), { cpfCnpj: docDono, numero: nfe.numero, modelo: '55' })) {
          return new Response(
            JSON.stringify({ error: `A NF-e ${nfe.numero} está com a chave de outra nota gravada (${nfe.chave_acesso}). O XML autorizado dela não existe; é preciso corrigir o status da nota antes de gerar a DANFE.` }),
            { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
      }

      // Fallback: nota autorizada sem XML gravado (ex.: recuperada por consulta de chave)
      // → remonta o XML a partir do payload original e anexa o protocolo autorizado.
      if (!xml && nfe.status === 'autorizada' && nfe.protocolo && String(nfe.chave_acesso || '').replace(/\D/g, '').length === 44) {
        try {
          console.log(`🔧 DANFE ${nfe.numero}: XML ausente, reconstruindo a partir do payload...`);
          const recResp = await fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/fiscal-api`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
            },
            body: JSON.stringify({ action: 'emit_nfe', nfe_id: nfe.id, reconstruir_xml: true }),
          });
          const recText = await recResp.text();
          console.log(`🔧 Reconstrução DANFE ${nfe.numero}: ${recResp.status} ${recText.substring(0, 300)}`);
          if (recResp.ok) {
            const { data: nfeRec } = await supabase
              .from('nfe')
              .select('xml_retorno')
              .eq('id', nfe.id)
              .maybeSingle();
            xml = normalizeXmlForDanfe(nfeRec?.xml_retorno);
          }
        } catch (err) {
          console.error('❌ Falha ao reconstruir XML para DANFE:', err);
        }
      }

      if (!xml) {
        return new Response(
          JSON.stringify({ error: 'XML autorizado indisponível para esta NF-e' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }


      const detCount = (xml.match(/<det\s/gi) || []).length;
      const compactDanfe = detCount > 120;
      // Orientação: respeita o que o ERP/usuário pediu; default = Retrato (P).
      // Modo compacto é independente da orientação — funciona em P e em L.
      const orientacaoReq = String(body?.orientacao ?? 'P').toUpperCase();
      const orientacao = orientacaoReq === 'L' ? 'L' : 'P';
      const mostrarCanhoto = body?.mostrar_canhoto !== undefined
        ? !!body.mostrar_canhoto
        : !compactDanfe;

      let phpResponse: Response;
      let phpText = '';
      try {
        phpResponse = await fetch(`${FISCAL_API_BASE_URL}/nfe/danfe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            xml,
            tipo: 'base64',
            orientacao,
            tamanho: 'A4',
            mostrar_canhoto: mostrarCanhoto,
            modo_compacto: compactDanfe,
            cancelada: nfe.status === 'cancelada',
          }),
        });
        phpText = await phpResponse.text();
      } catch (err: any) {
        return new Response(
          JSON.stringify({ error: 'Falha ao contatar gerador DANFE', details: err?.message }),
          { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      let phpData: any;
      try { phpData = JSON.parse(phpText); } catch { phpData = { raw: phpText }; }

      if (!phpResponse.ok || !phpData?.pdf_base64) {
        console.error('❌ DANFE PHP error', phpResponse.status, phpText.substring(0, 400));
        return new Response(
          JSON.stringify({
            error: phpData?.erro || 'Gerador DANFE indisponível (endpoint /nfe/danfe não publicado no api2)',
            status: phpResponse.status,
            details: phpText.substring(0, 500),
          }),
          { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({
          sucesso: true,
          pdf_base64: phpData.pdf_base64,
          chave: nfe.chave_acesso,
          numero: nfe.numero,
          filename: `DANFE-${nfe.numero || nfe.chave_acesso || nfe.id}.pdf`,
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({ error: 'Ação inválida. Use: register_empresa, emit_nfce, emit_nfe, cancel_nfce, cancel_nfe, cce_nfe, inutilizar_nfe, danfe_nfe, emit_mdfe, encerrar_mdfe, cancel_mdfe' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );


  } catch (error: any) {
    console.error('❌ Fiscal API error:', error);
    // ⚠️ Rollback: se o erro ocorreu durante uma emissão, o documento pode ter
    // ficado com status='processando' sem retorno da SEFAZ. Devolve para
    // 'pendente' com o erro registrado para que a fila reprocesse.
    try {
      const act = String(bodyRef?.action || '');
      const errMsg = `Falha inesperada fiscal-api: ${error?.message || 'erro desconhecido'}`;
      if (act === 'emit_nfe' && bodyRef?.nfe_id) {
        await supabase.from('nfe')
          .update({ status: 'pendente', erro_processamento: errMsg })
          .eq('id', bodyRef.nfe_id).eq('status', 'processando');
      } else if (act === 'emit_nfce' && bodyRef?.nfce_id) {
        await supabase.from('nfce')
          .update({ status: 'pendente', erro_processamento: errMsg })
          .eq('id', bodyRef.nfce_id).eq('status', 'processando').neq('status', 'abortada');
      } else if (act === 'emit_mdfe' && bodyRef?.mdfe_id) {
        await supabase.from('mdfe')
          .update({ status: 'pendente', erro_processamento: errMsg })
          .eq('id', bodyRef.mdfe_id).eq('status', 'processando');
      }
    } catch (rollbackErr) {
      console.error('❌ Rollback status falhou:', (rollbackErr as Error)?.message);
    }
    return new Response(
      JSON.stringify({ error: 'Erro interno', details: error.message }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});

// ============================================================================
// SHARED: Build update data from fiscal API response
// ============================================================================
function buildNfUpdateData(responseData: any): any {
  const validStatuses = ['pendente', 'processando', 'autorizada', 'rejeitada', 'cancelada', 'denegada', 'contingencia'];
  const mappedStatus = validStatuses.includes(responseData.status) ? responseData.status : 'processando';

  const updateData: any = {
    status: mappedStatus,
    processado_em: new Date().toISOString(),
  };

  const chaveAcesso = responseData.chave_acesso || responseData.chave || responseData.chNFe || responseData.chave_nfe || responseData.key;
  const protocolo = responseData.protocolo || responseData.nProt || responseData.protocol;
  const codigoRetorno = responseData.codigo_retorno || responseData.cStat || responseData.code;
  const motivoRetorno = responseData.motivo_retorno || responseData.xMotivo || responseData.motivo || responseData.message;
  const xmlRetorno = normalizeFiscalXml(responseData.xml_retorno || responseData.xml || responseData.xmlRetorno || responseData.procNFe || responseData.nfeProc);
  const xmlEnvio = normalizeFiscalXml(responseData.xml_envio || responseData.xmlEnvio || responseData.xmlEnvioBase64);
  const qrcodeUrl = responseData.qrcode_url || responseData.qrcode || responseData.urlQRCode || responseData.qr_code || responseData.qrCode || responseData.url_qrcode;
  const dataAutorizacao = responseData.data_autorizacao || responseData.dhRecbto || responseData.data_recebimento;

  if (chaveAcesso) updateData.chave_acesso = chaveAcesso;
  if (protocolo) updateData.protocolo = protocolo;
  if (codigoRetorno) updateData.codigo_retorno = codigoRetorno;
  if (motivoRetorno) updateData.motivo_retorno = motivoRetorno;
  if (xmlRetorno) updateData.xml_retorno = xmlRetorno;
  if (xmlEnvio) updateData.xml_envio = xmlEnvio;
  if (qrcodeUrl) updateData.qrcode_url = qrcodeUrl;
  if (dataAutorizacao) updateData.data_autorizacao = dataAutorizacao;

  return updateData;
}

function extractXmlCandidate(value: any): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return '';

  const preferred = ['xml_retorno', 'xml', 'xmlRetorno', 'procNFe', 'nfeProc', 'xml_envio'];
  for (const key of preferred) {
    const found = extractXmlCandidate(value[key]);
    if (found) return found;
  }
  for (const nested of Object.values(value)) {
    const found = extractXmlCandidate(nested);
    if (found) return found;
  }
  return '';
}

function normalizeFiscalXml(raw: any): string {
  let xml = extractXmlCandidate(raw).trim();
  if (!xml) return '';

  if (xml.startsWith('{') || xml.startsWith('[')) {
    try { xml = extractXmlCandidate(JSON.parse(xml)).trim() || xml; } catch {}
  }

  if (xml.includes('&lt;') && !xml.includes('<NFe') && !xml.includes('<procNFe')) {
    xml = xml
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }

  const trimmed = xml.trim();
  const compact = trimmed.replace(/\s+/g, '');
  if (!trimmed.startsWith('<') && /^[A-Za-z0-9+/=]+$/.test(compact) && compact.length > 40) {
    try {
      const bin = atob(compact);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      xml = new TextDecoder('utf-8').decode(bytes).trim();
    } catch {
      return '';
    }
  }

  const start = xml.search(/<\?xml|<procNFe|<NFe/i);
  if (start > 0) xml = xml.slice(start);
  xml = xml.replace(/^\uFEFF/, '').trim();
  return xml.startsWith('<') ? xml : '';
}

// ============================================================================
// SHARED: Handle cancel for both NFC-e and NF-e
// ============================================================================
async function handleCancel(supabase: any, tipo: 'nfce' | 'nfe', docId: string) {
  if (!docId) {
    return new Response(
      JSON.stringify({ error: `${tipo}_id é obrigatório` }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const table = tipo;
  const eventosTable = `${tipo}_eventos`;

  const { data: doc } = await supabase
    .from(table)
    .select(`*, ${eventosTable}(*)`)
    .eq('id', docId)
    .single();

  if (!doc) {
    return new Response(
      JSON.stringify({ error: `${tipo.toUpperCase()} não encontrada` }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  // Auto-register to ensure api_key is synced
  const { empresa, certificate, error: regError } = await ensureRegistered(supabase, doc.empresa_id);

  if (regError || !empresa?.api_key_fiscal) {
    return new Response(
      JSON.stringify({ error: 'Empresa não registrada na API fiscal' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const eventos = doc[eventosTable] || [];
  const cancelEvento = eventos
    .filter((e: any) => e.tipo_evento === 'cancelamento')
    .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())[0];

  const justificativa = cancelEvento?.justificativa || 'Cancelamento solicitado pelo emitente';

  const cancelPayload: any = {
    api_key: empresa.api_key_fiscal,
    chave: doc.chave_acesso,
    protocolo: doc.protocolo,
    justificativa,
  };

  if (certificate) {
    cancelPayload.certificado = {
      pfx_base64: certificate.base64,
      senha: certificate.senha,
    };
  }

  const endpoint = tipo === 'nfce' ? 'nfce/cancelar' : 'nfe/cancelar';
  console.log(`📡 Cancelling ${tipo.toUpperCase()} ${doc.numero}...`);

  const { response, text: responseText, data: responseData } = await postWithRetry(
    `${FISCAL_API_BASE_URL}/${endpoint}?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`,
    cancelPayload,
    { label: `Cancel ${tipo.toUpperCase()} ${doc.numero}` }
  );
  console.log(`📡 Cancel response (${response.status}):`, responseText.substring(0, 500));

  // Detect "already cancelled" (cStat 573) as success - happens when retrying
  const errStr = JSON.stringify(responseData).toLowerCase();
  const alreadyCancelled = errStr.includes('573') || errStr.includes('duplicidade de evento');

  if ((response.ok && (responseData.sucesso || responseData.success || responseData.status === 'cancelada')) || alreadyCancelled) {
    await supabase.from(table).update({ status: 'cancelada' }).eq('id', docId);

    if (cancelEvento) {
      await supabase.from(eventosTable).update({
        protocolo: responseData.protocolo || responseData.nProt || null,
        codigo_retorno: responseData.cStat || responseData.codigo_retorno || '135',
        motivo_retorno: responseData.xMotivo || responseData.motivo || 'Evento registrado e vinculado a NF-e',
        xml_retorno: responseData.xml_retorno || responseData.xml || null,
      }).eq('id', cancelEvento.id);
    }

    return new Response(
      JSON.stringify({ success: true, data: { id: docId, status: 'cancelada', ...responseData } }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  return errorResponse(
    friendlySefazError(responseData, { acao: 'cancelar' }),
    { details: responseData, sefaz: String(responseData?.erro || responseData?.xMotivo || '') }
  );
}

// ============================================================================
// SHARED: Carta de Correção Eletrônica (CC-e) - apenas NF-e modelo 55
// ============================================================================
async function handleCCe(supabase: any, nfeId: string, correcao: string, sequencia?: number) {
  if (!nfeId) {
    return new Response(
      JSON.stringify({ error: 'nfe_id é obrigatório' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
  if (!correcao || correcao.trim().length < 15 || correcao.trim().length > 1000) {
    return new Response(
      JSON.stringify({ error: 'Correção deve ter entre 15 e 1000 caracteres' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const { data: nfe } = await supabase
    .from('nfe')
    .select('*, nfe_eventos(*)')
    .eq('id', nfeId)
    .single();

  if (!nfe) {
    return new Response(
      JSON.stringify({ error: 'NF-e não encontrada' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
  if (nfe.status !== 'autorizada') {
    return new Response(
      JSON.stringify({ error: 'CC-e só pode ser emitida para NF-e autorizada' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
  if (!nfe.chave_acesso) {
    return new Response(
      JSON.stringify({ error: 'NF-e sem chave de acesso' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  // Determinar próxima sequência (max existente + 1) se não informada
  const cceEventos = (nfe.nfe_eventos || []).filter((e: any) => e.tipo_evento === 'carta_correcao');
  const nextSeq = sequencia && sequencia > 0
    ? sequencia
    : (cceEventos.reduce((max: number, e: any) => Math.max(max, e.sequencia || 0), 0) + 1);

  if (nextSeq > 20) {
    return new Response(
      JSON.stringify({ error: 'Limite de 20 CC-e por NF-e atingido' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const { empresa, certificate, error: regError } = await ensureRegistered(supabase, nfe.empresa_id);
  if (regError || !empresa?.api_key_fiscal) {
    return new Response(
      JSON.stringify({ error: 'Empresa não registrada na API fiscal' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  // Cria evento como pendente
  const { data: evento, error: insError } = await supabase
    .from('nfe_eventos')
    .insert({
      nfe_id: nfeId,
      tipo_evento: 'carta_correcao',
      sequencia: nextSeq,
      justificativa: correcao.trim(),
    })
    .select()
    .single();

  if (insError) {
    return new Response(
      JSON.stringify({ error: 'Erro ao registrar evento', details: insError.message }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const ccePayload: any = {
    api_key: empresa.api_key_fiscal,
    chave: nfe.chave_acesso,
    correcao: correcao.trim(),
    sequencia: nextSeq,
  };
  if (certificate) {
    ccePayload.certificado = { pfx_base64: certificate.base64, senha: certificate.senha };
  }

  console.log(`📡 Sending CC-e #${nextSeq} for NF-e ${nfe.numero}...`);

  const { response, text: responseText, data: responseData } = await postWithRetry(
    `${FISCAL_API_BASE_URL}/nfe/cce?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`,
    ccePayload,
    { label: `CC-e #${nextSeq} NF-e ${nfe.numero}` }
  );
  console.log(`📡 CC-e response (${response.status}):`, responseText.substring(0, 500));

  const isSuccess = response.ok && (responseData.sucesso || responseData.status === 'registrada' ||
    ['135', '136'].includes(String(responseData.cStat || '')));

  if (isSuccess) {
    await supabase.from('nfe_eventos').update({
      protocolo: responseData.protocolo || null,
      codigo_retorno: String(responseData.cStat || '135'),
      motivo_retorno: responseData.xMotivo || 'Evento registrado e vinculado a NF-e',
      xml_retorno: responseData.xml_retorno || null,
    }).eq('id', evento.id);

    return new Response(
      JSON.stringify({ success: true, data: { id: evento.id, sequencia: nextSeq, ...responseData } }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  // Falha: marca o evento com erro
  await supabase.from('nfe_eventos').update({
    codigo_retorno: String(responseData.cStat || ''),
    motivo_retorno: responseData.error || responseData.xMotivo || 'Erro ao registrar CC-e',
  }).eq('id', evento.id);

  return errorResponse(
    friendlySefazError(responseData, { acao: 'cce' }),
    { details: responseData, sefaz: String(responseData?.erro || responseData?.xMotivo || '') }
  );
}

// ============================================================================
// MDF-e (modelo 58) handlers — delega ao PHP api2 (sped-mdfe)
// ============================================================================
async function handleMdfeEmit(supabase: any, mdfeId: string) {
  if (!mdfeId) {
    return new Response(JSON.stringify({ error: 'mdfe_id é obrigatório' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const { data: mdfe } = await supabase
    .from('mdfe')
    .select('*, mdfe_documentos(*)')
    .eq('id', mdfeId).single();

  if (!mdfe) {
    return new Response(JSON.stringify({ error: 'MDF-e não encontrado' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const { empresa, certificate, error: regError } = await ensureRegistered(supabase, mdfe.empresa_id);
  if (regError || !empresa?.api_key_fiscal) {
    return new Response(JSON.stringify({ error: 'Empresa não registrada na API fiscal' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const cnpjEmit = (empresa.cnpj || '').replace(/\D/g, '');
  const nMDF = String(parseInt(mdfe.numero, 10)); // strip zeros
  const serie = String(parseInt(mdfe.serie, 10));

  const pe: any = mdfe.payload_entrada || {};
  // condutores: aceita condutor único (legado) ou lista
  const condutoresList = Array.isArray(pe.condutores) && pe.condutores.length > 0
    ? pe.condutores.map((c: any) => ({ nome: c.nome || c.xNome, cpf: String(c.cpf || c.CPF || '').replace(/\D/g, '') }))
    : [{ nome: mdfe.condutor_nome, cpf: mdfe.condutor_cpf }];

  const phpPayload: any = {
    api_key: empresa.api_key_fiscal,
    cnpj: cnpjEmit,
    mdfe: {
      numero: nMDF,
      serie,
      modal: 1,
      uf_ini: mdfe.uf_ini,
      uf_fim: mdfe.uf_fim,
      uf_percurso: mdfe.uf_percurso || [],
      data_emissao: pe.data_emissao || mdfe.data_emissao || null,
      dh_ini_viagem: pe.data_inicio_viagem || pe.dh_ini_viagem || new Date().toISOString().replace(/\.\d{3}Z$/, '-03:00'),
      veiculo: {
        placa: mdfe.placa,
        uf: mdfe.uf_placa || mdfe.uf_ini,
        tara: mdfe.tara,
        cap_kg: mdfe.cap_kg || 0,
        cap_m3: mdfe.cap_m3 || 0,
        tipo_rodado: pe.veiculo?.tipo_rodado || '06',
        tipo_carroceria: pe.veiculo?.tipo_carroceria || '02',
        renavam: pe.veiculo?.renavam || null,
        rntrc: mdfe.rntrc || pe.veiculo?.rntrc || null,
        prop: pe.veiculo?.prop || null,
      },
      reboques: Array.isArray(pe.reboques) ? pe.reboques : [],
      condutor: condutoresList[0],
      condutores: condutoresList,
      municipios_carregamento: Array.isArray(pe.municipios_carregamento) ? pe.municipios_carregamento : [],
      municipios_descarregamento: Array.isArray(pe.municipios_descarregamento) ? pe.municipios_descarregamento : [],
      documentos: (mdfe.mdfe_documentos || []).map((d: any) => ({
        tipo: d.tipo, chave: d.chave,
        c_mun_descarga: d.c_mun_descarga, x_mun_descarga: d.x_mun_descarga,
      })),
      totais: {
        valor_carga: Number(mdfe.valor_carga),
        peso_bruto: Number(mdfe.peso_bruto),
        unidade_peso: mdfe.unidade_peso === 2 ? '02' : '01',
      },
      tipo_carga: pe.tipo_carga || pe.tpCarga || '05',
      produto_predominante: mdfe.produto_predominante || null,
      cep_carregamento: mdfe.cep_carregamento || null,
      cep_descarregamento: mdfe.cep_descarregamento || null,
      info_adicional: mdfe.info_adicional || null,
      lacres: Array.isArray(pe.lacres) ? pe.lacres : [],
      ciot: Array.isArray(pe.ciot) ? pe.ciot : [],
      // infPag (pagamento do frete): obrigatorio na carga lotacao (rejeicao 302)
      pagamento: pe.pagamento || null,
      // tpEmit SEFAZ: 1=Prestador de Serviço de Transporte (exige seguro), 2=Carga Própria, 3=Prestador CT-e Globalizado
      // Default seguro = carga própria (2) para evitar rejeição 698 quando ERP não envia o campo
      tp_emit: Number(mdfe.tp_emit ?? pe.tp_emit ?? 2),
      // coluna mdfe.seguros vem como [] (truthy) e escondia o seguro enviado no payload: so vale se tiver itens
      seguros: (Array.isArray(mdfe.seguros) && mdfe.seguros.length) ? mdfe.seguros : (Array.isArray(pe.seguros) ? pe.seguros : []),
    },
  };

  if (certificate) phpPayload.certificado = { pfx_base64: certificate.base64, senha: certificate.senha };

  console.log(`📡 Emitting MDF-e ${mdfe.numero} via fiscal API...`);

  const url = `${FISCAL_API_BASE_URL}/mdfe/emitir?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${empresa.api_key_fiscal}` },
    body: JSON.stringify(phpPayload),
  });
  const text = await resp.text();
  console.log(`📡 MDF-e emit response (${resp.status}):`, text.substring(0, 800));

  // Detecta HTML / fatal error do PHP (api2). PHP fatal retorna HTTP 200 com HTML.
  const looksLikeHtml = /<br\s*\/?>|<b>|Fatal error|Stack trace|<html/i.test(text);
  let data: any;
  if (looksLikeHtml) {
    const fatalMatch = text.match(/Uncaught[^<]+/i)?.[0]?.trim()
      || text.match(/Fatal error[^<]+/i)?.[0]?.trim()
      || 'Fatal error PHP na API fiscal MDF-e';
    data = { erro: fatalMatch.substring(0, 500), php_error: true, raw: text.substring(0, 500) };
  } else {
    try { data = JSON.parse(text); } catch { data = { erro: 'Resposta não-JSON da API fiscal', raw: text.substring(0, 500) }; }
  }

  // Trata erro: HTTP !ok, ou {erro}, ou {success:false}, ou status rejeitado
  const hasErr = !resp.ok || data.erro || data.error
    || data.success === false || data.sucesso === false
    || (data.status && ['rejeitada','denegada','erro'].includes(String(data.status).toLowerCase()));

  if (hasErr) {
    const indispMdfe = respostaIndicaSefazIndisponivel(data);
    const errMsg = indispMdfe
      ? 'SEFAZ indisponível no momento — o MDF-e será reenviado automaticamente quando ela voltar.'
      : (data.erro || data.error || data.motivo || data.xMotivo || 'Erro na API fiscal MDF-e');
    await supabase.from('mdfe').update({
      status: indispMdfe ? 'pendente' : 'rejeitada',
      erro_processamento: String(errMsg).substring(0, 1000),
      motivo_retorno: JSON.stringify(data).substring(0, 1000),
      codigo_retorno: data.cStat || data.codigo || (data.php_error ? 'PHP_FATAL' : null),
      processado_em: new Date().toISOString(),
    }).eq('id', mdfeId);

    await supabase.rpc('registrar_log', {
      p_empresa_id: mdfe.empresa_id, p_nfce_id: mdfeId, p_token_api_id: mdfe.token_api_id,
      p_tipo: 'erro', p_categoria: 'emissao',
      p_mensagem: `Falha ao emitir MDF-e ${mdfe.numero}: ${String(errMsg).substring(0, 200)}`,
      p_detalhes: { tipo: 'mdfe', http_status: resp.status, php_error: !!data.php_error, response: data },
    });

    return new Response(JSON.stringify({ success: false, error: errMsg, details: data }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  // Sucesso — exige chave/protocolo OU status válido
  const chaveOk = data.chave || data.chave_acesso || data.chNFe;
  const protoOk = data.protocolo || data.nProt;
  const statusOk = data.status === 'autorizada' || (chaveOk && protoOk);

  const update: any = {
    status: statusOk ? 'autorizada' : 'processando',
    chave_acesso: data.chave || null,
    protocolo: data.protocolo || null,
    xml_retorno: data.xml || null,
    motivo_retorno: data.motivo || data.xMotivo || null,
    codigo_retorno: data.cStat || null,
    data_autorizacao: data.dhRecbto || (data.status === 'autorizada' ? new Date().toISOString() : null),
    processado_em: new Date().toISOString(),
  };
  await supabase.from('mdfe').update(update).eq('id', mdfeId);

  await supabase.rpc('registrar_log', {
    p_empresa_id: mdfe.empresa_id, p_nfce_id: mdfeId, p_token_api_id: mdfe.token_api_id,
    p_tipo: 'sucesso', p_categoria: 'emissao',
    p_mensagem: `MDF-e ${mdfe.numero} ${update.status} via API fiscal`,
    p_detalhes: { tipo: 'mdfe', protocolo: update.protocolo, chave: update.chave_acesso },
  });

  return new Response(JSON.stringify({ success: true, data: { ...update, id: mdfeId, numero: mdfe.numero, serie: mdfe.serie } }),
    { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

async function handleMdfeEncerrar(supabase: any, mdfeId: string, cMunDescarga: string, dtEnc: string) {
  const { data: mdfe } = await supabase.from('mdfe').select('*').eq('id', mdfeId).single();
  if (!mdfe) {
    return new Response(JSON.stringify({ error: 'MDF-e não encontrado' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  const { empresa, certificate } = await ensureRegistered(supabase, mdfe.empresa_id);
  if (!empresa?.api_key_fiscal) {
    return new Response(JSON.stringify({ error: 'Empresa não registrada' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const chave = String(mdfe.chave_acesso || '').replace(/\D/g, '');
  if (chave.length !== 44) {
    return new Response(JSON.stringify({ error: 'MDF-e sem chave de acesso autorizada' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  if (!mdfe.protocolo) {
    return new Response(JSON.stringify({ error: 'MDF-e sem protocolo de autorização' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  // cUF do encerramento = código IBGE da UF onde encerrou.
  // Deriva do código do município (2 primeiros dígitos); fallback: UF fim / chave.
  const cMun = String(cMunDescarga || '').replace(/\D/g, '');
  if (cMun.length !== 7) {
    return new Response(JSON.stringify({ error: 'c_mun_descarga deve ter 7 dígitos (IBGE)' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  const cUF = cMun.substring(0, 2) || UF_CODIGO[String(mdfe.uf_fim || '').toUpperCase()] || chave.substring(0, 2);

  // dtEnc precisa ser YYYY-MM-DD (sped-mdfe monta <dtEnc> direto)
  const dtEncNorm = (() => {
    const raw = String(dtEnc || '').trim();
    const m = raw.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
    const d = raw ? new Date(raw) : new Date();
    const brt = new Date((isNaN(d.getTime()) ? new Date() : d).getTime() - 3 * 3600_000);
    return brt.toISOString().slice(0, 10);
  })();

  const payload: any = {
    api_key: empresa.api_key_fiscal,
    cnpj: (empresa.cnpj || '').replace(/\D/g, ''),
    chave,
    protocolo: String(mdfe.protocolo),
    // nomes esperados pela API2 (sped-mdfe sefazEncerra)
    cUF,
    cMun,
    dtEnc: dtEncNorm,
    // aliases legados (compatibilidade)
    uf_descarga: mdfe.uf_fim,
    c_mun_descarga: cMun,
    data_encerramento: dtEncNorm,
  };
  if (certificate) payload.certificado = { pfx_base64: certificate.base64, senha: certificate.senha };

  const resp = await fetch(`${FISCAL_API_BASE_URL}/mdfe/encerrar?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${empresa.api_key_fiscal}` },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  let data: any; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  console.log(`📡 MDF-e encerrar (${resp.status}):`, text.substring(0, 400));

  const jaEncerrado = JSON.stringify(data).includes('duplicidade') || String(data.cStat || '') === '573';
  if ((!resp.ok || data.erro || data.error) && !jaEncerrado) {
    const motivo = data.erro || data.error || data.mensagem || data.xMotivo || data.raw || 'Erro ao encerrar';
    return new Response(JSON.stringify({ error: String(motivo).substring(0, 500), details: data }),
      { status: resp.status || 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }


  await supabase.from('mdfe').update({
    status: 'encerrada' as any, // status enum genérico — usa string livre se enum não tiver
    data_encerramento: new Date().toISOString(),
    protocolo_encerramento: data.protocolo || null,
  }).eq('id', mdfeId).then(async (r: any) => {
    // Se enum 'encerrada' não existir, faz fallback
    if (r.error) {
      await supabase.from('mdfe').update({
        data_encerramento: new Date().toISOString(),
        protocolo_encerramento: data.protocolo || null,
      }).eq('id', mdfeId);
    }
  });

  return new Response(JSON.stringify({ success: true, data: { id: mdfeId, ...data } }),
    { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

async function handleMdfeCancelar(supabase: any, mdfeId: string) {
  const { data: mdfe } = await supabase.from('mdfe').select('*, mdfe_eventos(*)').eq('id', mdfeId).single();
  if (!mdfe) {
    return new Response(JSON.stringify({ error: 'MDF-e não encontrado' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  const { empresa, certificate } = await ensureRegistered(supabase, mdfe.empresa_id);
  if (!empresa?.api_key_fiscal) {
    return new Response(JSON.stringify({ error: 'Empresa não registrada' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const cancelEvent = (mdfe.mdfe_eventos || [])
    .filter((e: any) => e.tipo_evento === 'cancelamento')
    .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())[0];
  const justificativa = cancelEvent?.justificativa || 'Cancelamento solicitado pelo emitente';

  const payload: any = {
    api_key: empresa.api_key_fiscal,
    cnpj: (empresa.cnpj || '').replace(/\D/g, ''),
    chave: mdfe.chave_acesso, protocolo: mdfe.protocolo,
    justificativa,
  };
  if (certificate) payload.certificado = { pfx_base64: certificate.base64, senha: certificate.senha };

  const resp = await fetch(`${FISCAL_API_BASE_URL}/mdfe/cancelar?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${empresa.api_key_fiscal}` },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  let data: any; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  console.log(`📡 MDF-e cancelar (${resp.status}):`, text.substring(0, 400));

  const errStr = JSON.stringify(data).toLowerCase();
  const alreadyCancelled = errStr.includes('573') || errStr.includes('duplicidade de evento');

  if ((resp.ok && (data.success || data.sucesso || data.status === 'cancelada')) || alreadyCancelled) {
    await supabase.from('mdfe').update({
      status: 'cancelada',
      data_cancelamento: new Date().toISOString(),
      protocolo_cancelamento: data.protocolo || null,
    }).eq('id', mdfeId);
    if (cancelEvent) {
      await supabase.from('mdfe_eventos').update({
        protocolo: data.protocolo || null,
        codigo_retorno: data.cStat || '135',
        motivo_retorno: data.xMotivo || 'Evento registrado e vinculado a MDF-e',
        xml_retorno: data.xml_retorno || null,
      }).eq('id', cancelEvent.id);
    }
    return new Response(JSON.stringify({ success: true, data: { id: mdfeId, status: 'cancelada', ...data } }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  return new Response(JSON.stringify({ error: 'Erro ao cancelar MDF-e na SEFAZ', details: data }),
    { status: resp.status || 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

// ============================================================================
// SHARED: Inutilização de numeração NF-e (modelo 55)
// ============================================================================
async function handleInutilizar(
  supabase: any,
  empresaId: string,
  serie: any,
  numeroInicial: any,
  numeroFinal: any,
  justificativa: string,
  modelo: '55' | '65' = '55',
) {
  if (!empresaId) {
    return new Response(JSON.stringify({ error: 'empresa_id é obrigatório' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  const nSerie = parseInt(String(serie ?? '1'), 10);
  const nIni = parseInt(String(numeroInicial ?? ''), 10);
  const nFin = parseInt(String(numeroFinal ?? numeroInicial ?? ''), 10);
  if (!nIni || !nFin || nFin < nIni) {
    return new Response(JSON.stringify({ error: 'numero_inicial / numero_final inválidos' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  const just = String(justificativa || '').trim();
  if (just.length < 15 || just.length > 255) {
    return new Response(JSON.stringify({ error: 'justificativa deve ter entre 15 e 255 caracteres' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const { empresa, certificate, error: regError } = await ensureRegistered(supabase, empresaId);
  if (regError || !empresa?.api_key_fiscal) {
    return new Response(JSON.stringify({ error: 'Empresa não registrada na API fiscal' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const payload: any = {
    api_key: empresa.api_key_fiscal,
    serie: nSerie,
    numero_inicial: nIni,
    numero_final: nFin,
    justificativa: just,
  };
  if (certificate) {
    payload.certificado = { pfx_base64: certificate.base64, senha: certificate.senha };
  }

  const endpoint = modelo === '65' ? '/nfce/inutilizar' : '/nfe/inutilizar';
  const docLabel = modelo === '65' ? 'NFC-e' : 'NF-e';
  const tabela = modelo === '65' ? 'nfce' : 'nfe';

  console.log(`📡 Inutilizando ${docLabel} série ${nSerie} ${nIni}-${nFin} (empresa ${empresaId})...`);
  const { response, text: responseText, data: responseData } = await postWithRetry(
    `${FISCAL_API_BASE_URL}${endpoint}?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`,
    payload,
    { label: `Inutilizar ${docLabel} ${nIni}-${nFin}` }
  );
  console.log(`📡 Inutilizar response (${response.status}):`, responseText.substring(0, 500));

  const alreadyInutilized = String(responseData?.cStat) === '563'
    || /ja existe pedido de inutilizacao|já existe pedido de inutilização/i.test(JSON.stringify(responseData));
  const ok = (response.ok && (responseData?.sucesso || responseData?.status === 'inutilizada' || String(responseData?.cStat) === '102'))
    || alreadyInutilized;

  await supabase.from('logs_fiscais').insert({
    empresa_id: empresaId,
    tipo: ok ? 'sucesso' : 'erro',
    categoria: modelo === '65' ? 'inutilizacao_nfce' : 'inutilizacao_nfe',
    mensagem: ok
      ? `${docLabel} série ${nSerie} ${nIni}-${nFin} inutilizada (cStat ${responseData?.cStat})`
      : `Falha ao inutilizar ${docLabel} série ${nSerie} ${nIni}-${nFin}`,
    detalhes: responseData,
  });

  if (ok) {
    const serieStr = String(nSerie).padStart(3, '0');
    const protocolo = String(responseData?.protocolo ?? responseData?.nProt ?? responseData?.protocol ?? '');
    const motivoInut = `Inutilizada SEFAZ: ${just}`;

    // 1) Marca registros existentes na faixa (não autorizados/cancelados) como 'inutilizada'
    await supabase.from(tabela)
      .update({
        status: 'inutilizada' as any,
        motivo_retorno: motivoInut,
        codigo_retorno: '102',
        protocolo: protocolo || null,
        updated_at: new Date().toISOString(),
      })
      .eq('empresa_id', empresaId)
      .eq('serie', serieStr)
      .in('status', ['pendente', 'rejeitada', 'denegada', 'processando', 'contingencia', 'abortada'])
      .gte('numero', String(nIni).padStart(9, '0'))
      .lte('numero', String(nFin).padStart(9, '0'));

    // 2) Cria placeholders 'inutilizada' para números sem registro
    try {
      const { data: existentes } = await supabase
        .from(tabela)
        .select('numero')
        .eq('empresa_id', empresaId)
        .eq('serie', serieStr)
        .gte('numero', String(nIni).padStart(9, '0'))
        .lte('numero', String(nFin).padStart(9, '0'));
      const existentesSet = new Set((existentes || []).map((r: any) => String(r.numero)));
      const novos: any[] = [];
      for (let n = nIni; n <= nFin; n++) {
        const num = String(n).padStart(9, '0');
        if (existentesSet.has(num)) continue;
        novos.push({
          empresa_id: empresaId,
          numero: num,
          serie: serieStr,
          ambiente: empresa.ambiente,
          valor_total: 0,
          payload_entrada: { inutilizacao: true, justificativa: just },
          status: 'inutilizada',
          motivo_retorno: motivoInut,
          codigo_retorno: '102',
          protocolo: protocolo || null,
        });
      }
      if (novos.length > 0) {
        await supabase.from(tabela).insert(novos);
      }
    } catch (e) {
      console.warn('Falha ao criar placeholders de inutilização:', (e as Error)?.message);
    }

    // 3) Remove números liberados na faixa (não podem mais ser reutilizados)
    await supabase.from('series_numeros_liberados')
      .delete()
      .eq('empresa_id', empresaId)
      .eq('tipo', modelo === '65' ? 'nfce' : 'nfe')
      .eq('serie', serieStr)
      .gte('numero', nIni)
      .lte('numero', nFin);

    return new Response(JSON.stringify({ success: true, data: responseData }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const sefazMsg = String(responseData?.erro || responseData?.error || responseData?.mensagem || '');
  const friendly = friendlySefazError(responseData, {
    acao: 'inutilizar',
    serie: nSerie,
    faixa: nIni === nFin ? String(nIni) : `${nIni}-${nFin}`,
  });
  return errorResponse(friendly, { details: responseData, sefaz: sefazMsg });
}


// ============================================================================
// CT-e (modelo 57) e CT-e OS (modelo 67)
// ============================================================================
function cteApi2Payload(cte: any, empresa: any) {
  const p = cte.payload_entrada || {};
  return {
    api_key: empresa.api_key_fiscal,
    cnpj: (empresa.cnpj || '').replace(/\D/g, ''),
    cte: {
      modelo: Number(cte.modelo ?? 57),
      numero: String(parseInt(cte.numero, 10)),
      serie: String(parseInt(cte.serie, 10)),
      data_emissao: cte.data_emissao,
      cfop: cte.cfop ?? p.cfop ?? null,
      natureza_operacao: cte.natureza_operacao ?? p.natureza_operacao ?? null,
      tp_cte: Number(cte.tp_cte ?? 0),
      tp_serv: Number(cte.tp_serv ?? 0),
      modal: p.modal ?? '01',
      tomador: cte.mod_tomador ?? p.tomador ?? 0,
      tomador_dados: p.tomador_dados ?? null,
      remetente: p.remetente ?? null,
      destinatario: p.destinatario ?? null,
      expedidor: p.expedidor ?? null,
      recebedor: p.recebedor ?? null,
      codigo_municipio_ini: cte.codigo_municipio_ini ?? null,
      municipio_ini: cte.municipio_ini ?? null,
      uf_ini: cte.uf_ini ?? null,
      codigo_municipio_fim: cte.codigo_municipio_fim ?? null,
      municipio_fim: cte.municipio_fim ?? null,
      uf_fim: cte.uf_fim ?? null,
      valor_total: Number(cte.valor_total ?? 0),
      valor_receber: Number(cte.valor_receber ?? cte.valor_total ?? 0),
      componentes: p.componentes ?? null,
      imposto: p.imposto ?? {
        cst: cte.cst_icms ?? '90',
        base_calculo: Number(cte.base_calculo_icms ?? 0),
        aliquota: Number(cte.aliquota_icms ?? 0),
        valor: Number(cte.valor_icms ?? 0),
      },
      valor_carga: Number(cte.valor_carga ?? 0),
      produto_predominante: cte.produto_predominante ?? null,
      peso_bruto: Number(cte.peso_bruto ?? 0),
      medidas: p.medidas ?? null,
      documentos: (cte.cte_documentos || []).map((d: any) => ({
        chave: d.chave, tipo: d.tipo, data_prevista: null,
      })),
      rntrc: cte.rntrc ?? p.rntrc ?? null,
      descricao_servico: p.descricao_servico ?? null,
      quantidade_carga: p.quantidade_carga ?? 0,
      taf: p.taf ?? null,
      nro_reg_estadual: p.nro_reg_estadual ?? null,
      ind_ie_toma: p.ind_ie_toma ?? null,
      veiculo: p.veiculo ?? null,
      seguro: p.seguro ?? null,
      tp_fretamento: p.tp_fretamento ?? null,
      data_viagem: p.data_viagem ?? null,
      tributos_federais: p.tributos_federais ?? null,
      ibs_cbs: p.ibs_cbs ?? null,
      info_adicional: cte.info_adicional ?? null,
    },
  };
}

async function handleCteEmit(supabase: any, cteId: string) {
  if (!cteId) {
    return new Response(JSON.stringify({ error: 'cte_id é obrigatório' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  const { data: cte } = await supabase.from('cte')
    .select('*, cte_documentos(*)').eq('id', cteId).single();
  if (!cte) {
    return new Response(JSON.stringify({ error: 'CT-e não encontrado' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const { empresa, certificate, error: regError } = await ensureRegistered(supabase, cte.empresa_id);
  if (regError || !empresa?.api_key_fiscal) {
    return new Response(JSON.stringify({ error: 'Empresa não registrada na API fiscal' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const payload: any = cteApi2Payload(cte, empresa);
  if (certificate) payload.certificado = { pfx_base64: certificate.base64, senha: certificate.senha };

  await supabase.from('cte').update({ status: 'processando' }).eq('id', cteId);

  const resp = await fetch(`${FISCAL_API_BASE_URL}/cte/emitir?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${empresa.api_key_fiscal}` },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  console.log(`📡 CT-e emit (${resp.status}):`, text.substring(0, 800));

  let data: any;
  const looksLikeHtml = /<br\s*\/?>|<b>|Fatal error|Stack trace|<html/i.test(text);
  if (looksLikeHtml) {
    // Extrai o motivo real do erro PHP (Uncaught / Fatal error / mensagem em <b>)
    const limpo = text
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const detalhe =
      limpo.match(/Uncaught[^]{0,400}?(?= in \/| Stack trace|$)/i)?.[0] ||
      limpo.match(/Fatal error:?[^]{0,400}?(?= in \/| Stack trace|$)/i)?.[0] ||
      limpo.slice(0, 400);
    data = {
      erro: `Falha na API fiscal CT-e: ${detalhe}`.substring(0, 900),
      php_error: true,
    };
  } else {
    try { data = JSON.parse(text); } catch { data = { erro: 'Resposta não-JSON da API fiscal', raw: text.substring(0, 500) }; }
  }

  const hasErr = !resp.ok || data.erro || data.error || data.sucesso === false || data.success === false;
  if (hasErr) {
    const indispCte = respostaIndicaSefazIndisponivel(data);
    const errMsg = indispCte
      ? 'SEFAZ indisponível no momento — o CT-e será reenviado automaticamente quando ela voltar.'
      : (data.erro || data.error || data.xMotivo || 'Erro na API fiscal CT-e');
    await supabase.from('cte').update({
      status: indispCte ? 'pendente' : 'rejeitada',
      erro_processamento: String(errMsg).substring(0, 1000),
      motivo_retorno: String(data.xMotivo || errMsg).substring(0, 1000),
      codigo_retorno: data.cStat || (data.php_error ? 'PHP_FATAL' : null),
      xml_retorno: data.xml_retorno || null,
      processado_em: new Date().toISOString(),
      tentativas: (cte.tentativas || 0) + 1,
    }).eq('id', cteId);

    await supabase.rpc('registrar_log', {
      p_empresa_id: cte.empresa_id, p_nfce_id: null, p_token_api_id: cte.token_api_id,
      p_tipo: 'erro', p_categoria: 'emissao',
      p_mensagem: `Falha ao emitir CT-e ${cte.numero}: ${String(errMsg).substring(0, 200)}`,
      p_detalhes: { tipo: 'cte', modelo: cte.modelo, response: data },
    });

    return new Response(JSON.stringify({ success: false, error: errMsg, details: data }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const update: any = {
    status: 'autorizada',
    chave_acesso: data.chave || null,
    protocolo: data.protocolo || null,
    xml_envio: data.xml || null,
    xml_retorno: data.xml_retorno || null,
    codigo_retorno: data.cStat || '100',
    motivo_retorno: data.xMotivo || 'Autorizado o uso do CT-e',
    data_autorizacao: new Date().toISOString(),
    processado_em: new Date().toISOString(),
    erro_processamento: null,
  };
  await supabase.from('cte').update(update).eq('id', cteId);

  await supabase.rpc('registrar_log', {
    p_empresa_id: cte.empresa_id, p_nfce_id: null, p_token_api_id: cte.token_api_id,
    p_tipo: 'sucesso', p_categoria: 'emissao',
    p_mensagem: `CT-e ${cte.numero} autorizado`,
    p_detalhes: { tipo: 'cte', modelo: cte.modelo, chave: update.chave_acesso, protocolo: update.protocolo },
  });

  return new Response(JSON.stringify({ success: true, data: { ...update, id: cteId, numero: cte.numero, serie: cte.serie, modelo: cte.modelo } }),
    { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

async function handleCteCancelar(supabase: any, cteId: string, justificativa?: string) {
  const { data: cte } = await supabase.from('cte').select('*, cte_eventos(*)').eq('id', cteId).single();
  if (!cte) {
    return new Response(JSON.stringify({ error: 'CT-e não encontrado' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  const { empresa, certificate } = await ensureRegistered(supabase, cte.empresa_id);
  if (!empresa?.api_key_fiscal) {
    return new Response(JSON.stringify({ error: 'Empresa não registrada' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const evento = (cte.cte_eventos || [])
    .filter((e: any) => e.tipo_evento === 'cancelamento')
    .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())[0];
  const just = justificativa || evento?.justificativa || 'Cancelamento solicitado pelo emitente';

  const payload: any = {
    api_key: empresa.api_key_fiscal,
    chave: cte.chave_acesso,
    protocolo: cte.protocolo,
    justificativa: just,
  };
  if (certificate) payload.certificado = { pfx_base64: certificate.base64, senha: certificate.senha };

  const resp = await fetch(`${FISCAL_API_BASE_URL}/cte/cancelar?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${empresa.api_key_fiscal}` },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  let data: any; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  console.log(`📡 CT-e cancelar (${resp.status}):`, text.substring(0, 400));

  const dup = /573|duplicidade de evento/i.test(JSON.stringify(data));
  if ((resp.ok && (data.sucesso || data.status === 'cancelada')) || dup) {
    await supabase.from('cte').update({
      status: 'cancelada',
      data_cancelamento: new Date().toISOString(),
      protocolo_cancelamento: data.protocolo || null,
    }).eq('id', cteId);
    if (evento) {
      await supabase.from('cte_eventos').update({
        protocolo: data.protocolo || null,
        codigo_retorno: data.cStat || '135',
        motivo_retorno: data.xMotivo || 'Evento registrado e vinculado ao CT-e',
        xml_retorno: data.xml_retorno || null,
      }).eq('id', evento.id);
    }
    return new Response(JSON.stringify({ success: true, data: { id: cteId, status: 'cancelada', ...data } }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  return new Response(JSON.stringify({ error: 'Erro ao cancelar CT-e na SEFAZ', details: data }),
    { status: resp.status || 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

async function handleCteCce(supabase: any, cteId: string, correcoes: any[], sequencia = 1) {
  const { data: cte } = await supabase.from('cte').select('*').eq('id', cteId).single();
  if (!cte) {
    return new Response(JSON.stringify({ error: 'CT-e não encontrado' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  const { empresa, certificate } = await ensureRegistered(supabase, cte.empresa_id);
  if (!empresa?.api_key_fiscal) {
    return new Response(JSON.stringify({ error: 'Empresa não registrada' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  const payload: any = {
    api_key: empresa.api_key_fiscal,
    chave: cte.chave_acesso,
    correcoes,
    sequencia,
  };
  if (certificate) payload.certificado = { pfx_base64: certificate.base64, senha: certificate.senha };

  const resp = await fetch(`${FISCAL_API_BASE_URL}/cte/carta-correcao?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${empresa.api_key_fiscal}` },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  let data: any; try { data = JSON.parse(text); } catch { data = { raw: text }; }

  if (resp.ok && (data.sucesso || data.status === 'registrada')) {
    await supabase.from('cte_eventos').insert({
      cte_id: cteId, tipo_evento: 'cce', sequencia,
      protocolo: data.protocolo || null, codigo_retorno: data.cStat || null,
      motivo_retorno: data.xMotivo || null, xml_retorno: data.xml_retorno || null,
      justificativa: JSON.stringify(correcoes).substring(0, 500),
    });
    return new Response(JSON.stringify({ success: true, data }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  return new Response(JSON.stringify({ error: 'Erro na carta de correção', details: data }),
    { status: resp.status || 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

async function handleCteDacte(supabase: any, cteId: string) {
  const { data: cte } = await supabase.from('cte').select('*').eq('id', cteId).single();
  if (!cte) {
    return new Response(JSON.stringify({ error: 'CT-e não encontrado' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  if (!cte.xml_envio) {
    return new Response(JSON.stringify({ error: 'CT-e sem XML autorizado' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  const { empresa } = await ensureRegistered(supabase, cte.empresa_id);
  const resp = await fetch(`${FISCAL_API_BASE_URL}/cte/dacte?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${empresa.api_key_fiscal}` },
    body: JSON.stringify({ api_key: empresa.api_key_fiscal, xml: cte.xml_envio, modelo: cte.modelo }),
  });
  const text = await resp.text();
  let data: any; try { data = JSON.parse(text); } catch { data = { raw: text.substring(0, 400) }; }
  if (!resp.ok || !data.pdf) {
    return new Response(JSON.stringify({ error: 'Erro ao gerar DACTE', details: data }),
      { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  return new Response(JSON.stringify({ success: true, data: { pdf: data.pdf } }),
    { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

async function handleCteConsultar(supabase: any, cteId: string) {
  const { data: cte } = await supabase.from('cte').select('*').eq('id', cteId).single();
  if (!cte) {
    return new Response(JSON.stringify({ error: 'CT-e não encontrado' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  if (!cte.chave_acesso) {
    return new Response(JSON.stringify({ error: 'CT-e sem chave de acesso — não é possível consultar na SEFAZ' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  const { empresa, certificate } = await ensureRegistered(supabase, cte.empresa_id);
  if (!empresa?.api_key_fiscal) {
    return new Response(JSON.stringify({ error: 'Empresa não registrada' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  const payload: any = { api_key: empresa.api_key_fiscal, chave: cte.chave_acesso };
  if (certificate) payload.certificado = { pfx_base64: certificate.base64, senha: certificate.senha };

  const resp = await fetch(`${FISCAL_API_BASE_URL}/cte/consultar?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${empresa.api_key_fiscal}` },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  let data: any; try { data = JSON.parse(text); } catch { data = { raw: text.substring(0, 400) }; }
  console.log(`📡 CT-e consulta (${resp.status}):`, text.substring(0, 300));

  if (!resp.ok || data.erro || data.error) {
    return new Response(JSON.stringify({ error: 'Erro ao consultar CT-e na SEFAZ', details: data }),
      { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const cStat = String(data.cStat || '');
  const update: any = {
    codigo_retorno: cStat || cte.codigo_retorno,
    motivo_retorno: data.xMotivo || cte.motivo_retorno,
  };
  if (cStat === '100' || cStat === '150') {
    update.status = 'autorizada';
    update.protocolo = data.protocolo || cte.protocolo;
    update.data_autorizacao = cte.data_autorizacao || new Date().toISOString();
    update.erro_processamento = null;
  } else if (cStat === '101' || cStat === '135' || cStat === '155') {
    update.status = 'cancelada';
  } else if (cStat === '110' || cStat === '301' || cStat === '302') {
    update.status = 'denegada';
  }
  if (cte.status !== 'cancelada') {
    await supabase.from('cte').update(update).eq('id', cteId);
  }

  return new Response(JSON.stringify({ success: true, data: { id: cteId, ...update, cStat, xMotivo: data.xMotivo } }),
    { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

async function handleCteInutilizar(
  supabase: any, empresaId: string, serie: string, numeroInicial: number,
  numeroFinal: number, justificativa?: string, modelo = 57,
) {
  if (!empresaId || !numeroInicial) {
    return new Response(JSON.stringify({ error: 'empresa_id, serie e numero_inicial são obrigatórios' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
  const just = justificativa && justificativa.length >= 15
    ? justificativa
    : 'CTE NAO CONSTA NA BASE DE DADOS DA SEFAZ';

  const { empresa, certificate } = await ensureRegistered(supabase, empresaId);
  if (!empresa?.api_key_fiscal) {
    return new Response(JSON.stringify({ error: 'Empresa não registrada' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const payload: any = {
    api_key: empresa.api_key_fiscal,
    serie: parseInt(String(serie || '1').replace(/\D/g, ''), 10) || 1,
    numero_inicial: Number(numeroInicial),
    numero_final: Number(numeroFinal || numeroInicial),
    justificativa: just,
    modelo,
  };
  if (certificate) payload.certificado = { pfx_base64: certificate.base64, senha: certificate.senha };

  const resp = await fetch(`${FISCAL_API_BASE_URL}/cte/inutilizar?api_key=${encodeURIComponent(empresa.api_key_fiscal)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${empresa.api_key_fiscal}` },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  let data: any; try { data = JSON.parse(text); } catch { data = { raw: text.substring(0, 400) }; }
  console.log(`📡 CT-e inutilizar (${resp.status}):`, text.substring(0, 300));

  if (!resp.ok || data.erro || data.error || data.sucesso === false) {
    return new Response(JSON.stringify({ error: data.erro || data.error || 'Erro ao inutilizar CT-e', details: data }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const tipo = modelo === 67 ? 'cteos' : 'cte';
  await supabase.rpc('registrar_log', {
    p_empresa_id: empresaId, p_nfce_id: null, p_token_api_id: null,
    p_tipo: 'sucesso', p_categoria: 'inutilizacao',
    p_mensagem: `Numeração ${tipo} série ${serie} ${numeroInicial}-${numeroFinal || numeroInicial} inutilizada`,
    p_detalhes: { modelo, protocolo: data.protocolo, cStat: data.cStat },
  });

  return new Response(JSON.stringify({ success: true, data }),
    { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

