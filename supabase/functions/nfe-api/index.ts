import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { saveCertificadoAtomico } from '../_shared/pfx.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-api-key, x-partner-key',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
};

/** Conferir deploy: GET .../nfe-api?build=1 */
const NFE_API_BUILD_ID = 'ecca00d-serie-001';

interface NFePayload {
  external_id?: string;
  natureza_operacao?: string;
  finalidade?: string;
  modalidade_frete?: string;
  tp_nf?: number; // 0=entrada, 1=saída; se omitido, deriva do CFOP
  // Reforma Tributária - Grupo B
  d_prev_entrega?: string;
  c_mun_fg_ibs?: string;
  tp_nf_debito?: string;
  tp_nf_credito?: string;
  ind_intermed?: number;
  // Compra Governamental
  tp_ente_gov?: number;
  tp_oper_gov?: number;
  p_redutor_gov?: number;
  destinatario?: {
    cpf_cnpj?: string;
    nome?: string;
    ie?: string;
    email?: string;
    logradouro?: string;
    numero?: string;
    complemento?: string;
    bairro?: string;
    municipio?: string;
    codigo_municipio?: string;
    uf?: string;
    cep?: string;
    telefone?: string;
  };
  serie?: string;
  itens: {
    codigo: string;
    descricao: string;
    ncm?: string;
    cfop: string;
    unidade: string;
    quantidade: number;
    valor_unitario: number;
    cst_icms?: string;
    csosn?: string;
    aliquota_icms?: number;
    base_calculo_icms?: number;
    aliquota_fcp?: number;
    base_calculo_icms_st?: number;
    aliquota_icms_st?: number;
    mva_icms_st?: number;
    // Campos opcionais para CSTs específicos
    p_red_bc?: number;          // CST 20, 70 (redução de BC)
    p_red_bc_st?: number;       // CST 10, 70 (redução de BC do ST)
    p_diferimento?: number;     // CST 51 (% diferimento)
    valor_icms_op?: number;     // CST 51 (ICMS da operação)
    valor_icms_dif?: number;    // CST 51 (ICMS diferido)
    mod_bc?: string;            // Modalidade BC ICMS (0,1,2,3)
    mod_bc_st?: string;         // Modalidade BC ICMS-ST (0..6)
    motivo_desoneracao?: string; // CST 40, 41, 50 desoneradas
    valor_icms_desonerado?: number;
    p_cred_sn?: number;         // CSOSN 101, 201, 900
    valor_cred_icms_sn?: number;
    cst_ipi?: string;
    aliquota_ipi?: number;
    base_calculo_ipi?: number;
    cst_pis?: string;
    aliquota_pis?: number;
    base_calculo_pis?: number;
    cst_cofins?: string;
    aliquota_cofins?: number;
    base_calculo_cofins?: number;
    // Reforma Tributária - IBS/CBS (Grupo UB)
    cst_ibs_cbs?: string;
    c_class_trib?: string;
    vbc_ibs_cbs?: number;
    aliquota_ibs_uf?: number;
    aliquota_ibs_mun?: number;
    aliquota_cbs?: number;
    p_red_aliq_ibs_uf?: number;
    p_aliq_efet_ibs_uf?: number;
    p_red_aliq_ibs_mun?: number;
    p_aliq_efet_ibs_mun?: number;
    p_red_aliq_cbs?: number;
    p_aliq_efet_cbs?: number;
    valor_dif_ibs_uf?: number;
    valor_dif_ibs_mun?: number;
    valor_dif_cbs?: number;
    valor_dev_trib_ibs_uf?: number;
    valor_dev_trib_ibs_mun?: number;
    valor_dev_trib_cbs?: number;
    ind_doacao?: number;
    ind_bem_movel_usado?: number;
    // Imposto Seletivo
    cst_is?: string;
    c_class_trib_is?: string;
    vbc_is?: number;
    aliquota_is?: number;
    base_calculo_is?: number;
    base_calculo_ibs?: number;
    base_calculo_cbs?: number;
  }[];
  valor_desconto?: number;
  valor_frete?: number;
  valor_seguro?: number;
  valor_outras_despesas?: number;
  observacoes?: string;
}

interface CancelPayload {
  justificativa: string;
}

/**
 * Mapeia aliases do emit-smart / nfe-proxy (cst_cbs, cst_ibs, base_calculo_*)
 * para o formato nativo da API (cst_ibs_cbs, vbc_ibs_cbs, aliquota_ibs_uf).
 */
function normalizeReformaPayloadItem(item: Record<string, unknown>): Record<string, unknown> {
  const aliqCbs = Number(item.aliquota_cbs ?? 0);
  const aliqIbsUf = Number(item.aliquota_ibs_uf ?? item.aliquota_ibs ?? 0);
  const aliqIbsMun = Number(item.aliquota_ibs_mun ?? 0);
  const hasReforma = Boolean(
    item.cst_ibs_cbs || item.cst_cbs || item.cst_ibs || item.g_trib_fed || item.ibscbs
    || aliqCbs > 0 || aliqIbsUf > 0 || aliqIbsMun > 0,
  );
  if (!hasReforma) return item;

  const qty = Number(item.quantidade ?? 0);
  const vUnit = Number(item.valor_unitario ?? 0);
  const valorItem = Number(item.valor_total ?? qty * vUnit);
  const vbc = Number(
    item.vbc_ibs_cbs ?? item.base_calculo_cbs ?? item.base_calculo_ibs ?? valorItem,
  );
  const cstDigits = String(item.cst_ibs_cbs ?? item.cst_cbs ?? item.cst_ibs ?? '').replace(/\D/g, '');
  const cst = /^\d{3}$/.test(cstDigits) ? cstDigits : '000';
  const classDigits = String(item.c_class_trib ?? item.cClassTrib ?? '').replace(/\D/g, '');
  const cClassTrib = /^\d{6}$/.test(classDigits) && !/^0+$/.test(classDigits) ? classDigits : '000001';

  return {
    ...item,
    cst_ibs_cbs: cst,
    cst_cbs: cst,
    cst_ibs: cst,
    c_class_trib: cClassTrib,
    vbc_ibs_cbs: vbc > 0 ? vbc : valorItem,
    aliquota_cbs: aliqCbs,
    aliquota_ibs_uf: aliqIbsUf,
    aliquota_ibs_mun: aliqIbsMun,
    base_calculo_cbs: Number(item.base_calculo_cbs ?? vbc),
    base_calculo_ibs: Number(item.base_calculo_ibs ?? vbc),
  };
}

function isCsosnSemBaseIcms(item: { csosn?: string }): boolean {
  return ['102', '103', '300', '400'].includes(String(item.csosn || '').replace(/\D/g, ''));
}

function baseIcmsItem(item: { csosn?: string; base_calculo_icms?: number }, valorItem: number): number {
  if (isCsosnSemBaseIcms(item)) return 0;
  return item.base_calculo_icms ?? valorItem;
}

function valorIcmsItem(item: { csosn?: string; aliquota_icms?: number; valor_icms?: number; base_calculo_icms?: number }, valorItem: number): number {
  if (isCsosnSemBaseIcms(item)) return 0;
  return item.valor_icms ?? (baseIcmsItem(item, valorItem) * (item.aliquota_icms || 0) / 100);
}

/** NF-e: série canônica em 3 dígitos — "1", "001" e "0001" → "001". */
function normalizeSerieFiscal(serie: string | null | undefined): string {
  const t = String(serie ?? '001').trim();
  if (!t) return '001';
  if (/^\d+$/.test(t)) return String(parseInt(t, 10)).padStart(3, '0');
  return t;
}

function serieAliases(serie: string): string[] {
  const t = String(serie).trim();
  const canon = normalizeSerieFiscal(t);
  const set = new Set<string>([t, canon]);
  if (/^\d+$/.test(canon)) {
    const n = parseInt(canon, 10);
    for (const width of [1, 2, 3, 4]) {
      set.add(String(n).padStart(width, '0'));
    }
  }
  return [...set];
}

/** Evita reiniciar em 000000003 quando já existem NF-e autorizadas na mesma série. */
async function syncSerieNumeroAtual(
  supabase: ReturnType<typeof createClient>,
  empresaId: string,
  serie: string,
): Promise<void> {
  const aliases = serieAliases(serie);
  const canon = normalizeSerieFiscal(serie);

  const { data: nfes } = await supabase
    .from('nfe')
    .select('numero, serie, status')
    .eq('empresa_id', empresaId)
    .in('serie', aliases)
    .in('status', ['autorizada', 'autorizado', 'cancelada']);

  let maxNum = 0;
  for (const row of nfes || []) {
    const digits = String(row.numero || '').replace(/\D/g, '');
    const n = parseInt(digits || '0', 10);
    if (n > maxNum) maxNum = n;
  }
  if (maxNum <= 0) return;

  for (const s of aliases) {
    const { data: row } = await supabase
      .from('series_fiscais')
      .select('id, numero_atual')
      .eq('empresa_id', empresaId)
      .eq('tipo', 'nfe')
      .eq('serie', s)
      .maybeSingle();

    if (row && (row.numero_atual ?? 0) < maxNum) {
      await supabase
        .from('series_fiscais')
        .update({ numero_atual: maxNum, updated_at: new Date().toISOString() })
        .eq('id', row.id);
    }
  }

  const { data: canonRow } = await supabase
    .from('series_fiscais')
    .select('id, numero_atual')
    .eq('empresa_id', empresaId)
    .eq('tipo', 'nfe')
    .eq('serie', canon)
    .maybeSingle();

  if (!canonRow) {
    // Não criamos série automaticamente. Se a canônica não existe, apenas
    // sincroniza aliases já existentes (feito acima) e sai.
    return;
  }
  if ((canonRow.numero_atual ?? 0) < maxNum) {
    await supabase
      .from('series_fiscais')
      .update({ numero_atual: maxNum, updated_at: new Date().toISOString() })
      .eq('id', canonRow.id);
  }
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

// ===== Destinatario NF-e: aceita nomes alternativos (ex.: ComandaTech) e, em producao, exige endereco completo =====
function primeiroValorDest(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    if (v !== undefined && v !== null && typeof v !== 'object' && String(v).trim() !== '') return String(v).trim();
  }
  return undefined;
}

/** Preenche os campos no formato da API a partir de nomes alternativos. Nunca sobrescreve o que ja veio no formato certo. */
function normalizarDestinatarioNfe(payload: any): void {
  const d = payload?.destinatario;
  if (!d || typeof d !== 'object') return;
  const e: any = d.endereco && typeof d.endereco === 'object' ? d.endereco : {};
  const enderecoTexto = typeof d.endereco === 'string' ? d.endereco : undefined;
  const preencher = (campo: string, ...candidatos: unknown[]) => {
    if (primeiroValorDest(d[campo]) !== undefined) return;
    const v = primeiroValorDest(...candidatos);
    if (v !== undefined) d[campo] = v;
  };
  preencher('cpf_cnpj', d.cnpj_cpf, d.cnpj, d.cpf, d.documento);
  preencher('nome', d.razao_social, d.xNome, d.nome_razao_social);
  preencher('logradouro', e.logradouro, e.xLgr, d.xLgr, enderecoTexto);
  preencher('numero', e.numero, e.nro, d.nro);
  preencher('complemento', e.complemento, e.xCpl, d.xCpl);
  preencher('bairro', e.bairro, e.xBairro, d.xBairro);
  preencher('municipio', e.municipio, e.cidade, e.xMun, d.cidade, d.xMun);
  preencher('codigo_municipio', e.codigo_municipio, e.cMun, e.codigo_ibge, d.cMun, d.codigo_ibge);
  preencher('uf', e.uf, e.UF, d.UF);
  preencher('cep', e.cep, e.CEP, d.CEP);
  preencher('ie', d.inscricao_estadual, d.IE);
  preencher('telefone', d.fone, e.telefone, e.fone);
  if (typeof d.uf === 'string') d.uf = d.uf.trim().toUpperCase();
  if (typeof d.cep === 'string') d.cep = d.cep.replace(/\D/g, '');
}

/** Campos que a SEFAZ exige do destinatario de uma NF-e (modelo 55) em operacao interna/interestadual. */
function validarDestinatarioNfe(payload: any): Array<{ item: number; campo: string; mensagem: string }> {
  const erros: Array<{ item: number; campo: string; mensagem: string }> = [];
  const add = (campo: string, mensagem: string) => erros.push({ item: 0, campo: campo ? `destinatario.${campo}` : 'destinatario', mensagem });
  const d = payload?.destinatario;
  if (!d || typeof d !== 'object') {
    add('', 'Destinatário é obrigatório na NF-e modelo 55. Envie o objeto "destinatario".');
    return erros;
  }
  const uf = String(d.uf ?? '').trim().toUpperCase();
  const idDest = Number((payload as any).id_dest ?? (payload as any).idDest ?? 0);
  const exterior = uf === 'EX' || idDest === 3;
  if (!primeiroValorDest(d.nome)) add('nome', 'Nome/razão social do destinatário é obrigatório (envie "nome" ou "razao_social").');
  if (exterior) {
    if (!primeiroValorDest(d.id_estrangeiro, d.idEstrangeiro)) add('id_estrangeiro', 'Operação com o exterior exige o documento do estrangeiro (id_estrangeiro).');
    return erros;
  }
  const doc = String(d.cpf_cnpj ?? '').replace(/\D/g, '');
  if (doc.length !== 11 && doc.length !== 14) add('cpf_cnpj', 'CPF (11 dígitos) ou CNPJ (14 dígitos) do destinatário é obrigatório (envie "cpf_cnpj", "cpf" ou "cnpj").');
  if (!primeiroValorDest(d.logradouro)) add('logradouro', 'Logradouro do destinatário é obrigatório (envie "logradouro" ou "endereco.logradouro").');
  if (!primeiroValorDest(d.numero)) add('numero', 'Número do endereço do destinatário é obrigatório (use "S/N" se não houver).');
  if (!primeiroValorDest(d.bairro)) add('bairro', 'Bairro do destinatário é obrigatório.');
  if (!primeiroValorDest(d.municipio)) add('municipio', 'Município do destinatário é obrigatório.');
  if (!/^\d{7}$/.test(String(d.codigo_municipio ?? '').replace(/\D/g, ''))) add('codigo_municipio', 'Código IBGE do município do destinatário (7 dígitos) é obrigatório.');
  if (!/^[A-Z]{2}$/.test(uf)) add('uf', 'UF do destinatário é obrigatória (2 letras, ex.: RS). Sem UF a operação seria tratada como exterior e rejeitada pela SEFAZ (cStat 720).');
  if (String(d.cep ?? '').replace(/\D/g, '').length !== 8) add('cep', 'CEP do destinatário é obrigatório (8 dígitos).');
  return erros;
}

function shouldDeferTransmit(payload: NFePayload): boolean {
  const p = payload as Record<string, unknown>;
  return p.transmitir === false
    || p.transmitir_sefaz === false
    || p.auto_transmitir === false
    || p.somente_gerar === true
    || p.validar_apenas === true
    || p.preview === true;
}

/** Formata um Date como ISO com offset -03:00 (America/Sao_Paulo). */
function isoSaoPaulo(d: Date): string {
  const local = new Date(d.getTime() - 3 * 60 * 60 * 1000);
  return `${local.toISOString().slice(0, 19)}-03:00`;
}

/**
 * Converte uma data informada pelo cliente para ISO 8601 com offset -03:00 (America/Sao_Paulo).
 * - "YYYY-MM-DD" no passado -> meio-dia local (retroativa)
 * - "YYYY-MM-DD" de hoje    -> hora atual (evita rejeição 703 "emissão no futuro")
 * - qualquer data futura    -> limitada ao instante atual (menos 1 min de folga)
 */
export function toSaoPauloIso(value: unknown): string | null {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;

  const agora = new Date();
  const limite = new Date(agora.getTime() - 60 * 1000);

  let iso: string | null = null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const hojeSP = isoSaoPaulo(agora).slice(0, 10);
    iso = raw >= hojeSP ? isoSaoPaulo(limite) : `${raw}T12:00:00-03:00`;
  } else {
    const semOffset = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?$/);
    if (semOffset) {
      iso = `${semOffset[1]}T${semOffset[2]}${semOffset[3] || ':00'}-03:00`;
    } else {
      const d = new Date(raw);
      if (isNaN(d.getTime())) return null;
      iso = isoSaoPaulo(d);
    }
  }

  // Nunca permitir data/hora de emissão no futuro (rejeição 703)
  const parsed = new Date(iso);
  if (!isNaN(parsed.getTime()) && parsed.getTime() > agora.getTime()) {
    iso = isoSaoPaulo(limite);
  }
  return iso;
}


/** Extrai dhEmi/dhSaiEnt informados pelo cliente (aceita vários aliases). */
export function extrairDatasCliente(payload: any): { dhEmi: string | null; dhSaiEnt: string | null } {
  const p = (payload || {}) as Record<string, any>;
  const ide = { ...(p.extras?.ide || {}), ...(p.ide || {}) } as Record<string, any>;

  const dhEmi = toSaoPauloIso(
    p.dhEmi ?? p.dh_emi ?? p.data_hora_emissao ?? ide.dhEmi ?? ide.dh_emi ?? ide.d_emi ?? p.data_emissao ?? p.dEmi,
  );
  const dhSaiEnt = toSaoPauloIso(
    p.dhSaiEnt ?? p.dh_sai_ent ?? ide.dhSaiEnt ?? ide.dh_sai_ent ?? p.data_saida ?? p.dSaiEnt,
  );

  return { dhEmi, dhSaiEnt };
}



function decodeXmlBodyField(raw: unknown): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (s.startsWith('<')) return s;
  try {
    const dec = atob(s);
    if (dec.includes('<')) return dec;
  } catch { /* ignore */ }
  return null;
}

async function hashToken(token: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(token);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Cache curto (60s) da validação de token e do carimbo de ultimo_uso.
 * Toda chamada da API batia no banco — foi a primeira consulta a travar
 * durante a saturação. O cache vive na instância da função e expira sozinho.
 */
const TOKEN_TTL_MS = 60_000;
const tokenCache = new Map<string, { exp: number; data: any[] }>();
const ultimoUsoCache = new Map<string, number>();

async function validarTokenCached(supabase: any, tokenHash: string): Promise<any[] | null> {
  const hit = tokenCache.get(tokenHash);
  if (hit && hit.exp > Date.now()) return hit.data;
  const { data, error } = await supabase.rpc('validar_token_api', { p_token_hash: tokenHash });
  if (error || !data || data.length === 0) {
    tokenCache.delete(tokenHash);
    return null;
  }
  if (tokenCache.size > 500) tokenCache.clear();
  tokenCache.set(tokenHash, { exp: Date.now() + TOKEN_TTL_MS, data });
  return data;
}

function marcarUltimoUso(supabase: any, tokenId: string, ip: string) {
  const last = ultimoUsoCache.get(tokenId) ?? 0;
  if (Date.now() - last < TOKEN_TTL_MS) return; // no máximo 1 escrita/min por token
  ultimoUsoCache.set(tokenId, Date.now());
  supabase
    .from('tokens_api')
    .update({ ultimo_uso: new Date().toISOString(), ip_ultimo_uso: ip })
    .eq('id', tokenId)
    .then(() => {}, (e: unknown) => console.warn('ultimo_uso update falhou:', e));
}


function extractXmlCandidate(value: any): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return '';

  for (const key of ['xml_retorno', 'xml', 'xmlRetorno', 'procNFe', 'nfeProc', 'xml_envio']) {
    const found = extractXmlCandidate(value[key]);
    if (found) return found;
  }
  for (const nested of Object.values(value)) {
    const found = extractXmlCandidate(nested);
    if (found) return found;
  }
  return '';
}

function normalizeXmlResponse(raw: any): string | null {
  let xml = extractXmlCandidate(raw).trim();
  if (!xml) return null;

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

  const compact = xml.trim().replace(/\s+/g, '');
  if (!xml.trim().startsWith('<') && /^[A-Za-z0-9+/=]+$/.test(compact) && compact.length > 40) {
    try {
      const bin = atob(compact);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      xml = new TextDecoder('utf-8').decode(bytes).trim();
    } catch {
      return null;
    }
  }

  const start = xml.search(/<\?xml|<procNFe|<NFe/i);
  if (start > 0) xml = xml.slice(start);
  xml = xml.replace(/^\uFEFF/, '').trim();
  return xml.startsWith('<') ? xml : null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  const urlBuild = new URL(req.url);
  if (req.method === 'GET' && urlBuild.searchParams.get('build') === '1') {
    return new Response(
      JSON.stringify({ build: NFE_API_BUILD_ID, function: 'nfe-api' }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'X-Nfe-Api-Build': NFE_API_BUILD_ID } },
    );
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  try {
    const url = new URL(req.url);
    const pathParts = url.pathname.split('/').filter(Boolean);

    // ===== PUBLIC ENDPOINT: POST /nfe-api/register =====
    const subPath = pathParts.length >= 2 ? pathParts.slice(1).join('/') : '';

    // ===== Health leve (não consulta tabelas) =====
    if (req.method === 'GET' && subPath === 'health') {
      return new Response(
        JSON.stringify({ status: 'ok', service: 'nfe-api', build: NFE_API_BUILD_ID, ts: new Date().toISOString() }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }


    if (req.method === 'POST' && subPath === 'register') {
      const body = await req.json();
      const { cnpj, razao_social, email, nome_fantasia, inscricao_estadual, uf, codigo_municipio } = body;
      const municipio = body.municipio || body.cidade;
      const regimeIn = String(body.regime_tributario || '').toLowerCase();
      const crtIn = Number(body.crt ?? body.codigo_regime_tributario ?? 0);
      const regimeTributario =
        ['simples_nacional', 'mei', 'lucro_presumido', 'lucro_real'].includes(regimeIn)
          ? regimeIn
          : crtIn === 3 ? 'lucro_presumido' : crtIn === 2 ? 'simples_nacional' : 'simples_nacional';

      if (!cnpj || !razao_social) {
        return new Response(
          JSON.stringify({ success: false, error: 'Campos cnpj e razao_social são obrigatórios.', code: 'VALIDATION_ERROR' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const cnpjClean = cnpj.replace(/\D/g, '');
      if (cnpjClean.length !== 11 && cnpjClean.length !== 14) {
        return new Response(
          JSON.stringify({ success: false, error: 'CNPJ/CPF deve ter 11 ou 14 dígitos.', code: 'VALIDATION_ERROR' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Check if CNPJ already registered
      const tipoPessoa = cnpjClean.length === 11 ? 'PF' : 'PJ';
      const cnpjField = tipoPessoa === 'PF' ? 'cpf' : 'cnpj';
      const { data: existingEmpresa } = await supabase
        .from('empresas')
        .select('id')
        .eq(cnpjField, cnpjClean)
        .maybeSingle();

      if (existingEmpresa) {
        return new Response(
          JSON.stringify({ success: false, error: 'CNPJ/CPF já possui cadastro. Use o endpoint de tokens para gerar novos acessos.', code: 'ALREADY_REGISTERED' }),
          { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // ===== Parceiro (opcional). Sem chave => comportamento atual (i9) =====
      // Chave enviada no header x-partner-key ou no corpo (partner_key / chave_parceiro).
      const partnerKey = (req.headers.get('x-partner-key') || body.partner_key || body.chave_parceiro || '').trim();
      let parceiroId: string | null = null;
      if (partnerKey) {
        const partnerHash = await hashToken(partnerKey);
        const { data: parceiroValido } = await supabase
          .rpc('validar_chave_parceiro', { _chave_hash: partnerHash });
        const resolvido = Array.isArray(parceiroValido) ? parceiroValido[0] : parceiroValido;
        parceiroId = (typeof resolvido === 'string' ? resolvido : resolvido?.id) ?? null;
        if (!parceiroId) {
          return new Response(
            JSON.stringify({ success: false, error: 'Chave de parceiro inválida ou inativa.', code: 'PARTNER_INVALID' }),
            { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
      }

      // Dono da empresa: usuário do parceiro quando houver; senão o admin da plataforma
      // (cadastro via API não tem usuário autenticado).
      let ownerUserId = '00000000-0000-0000-0000-000000000000';
      if (parceiroId) {
        const { data: parceiroUser } = await supabase
          .from('parceiro_usuarios')
          .select('user_id, created_at')
          .eq('parceiro_id', parceiroId)
          .order('created_at', { ascending: true })
          .limit(1)
          .maybeSingle();
        if (parceiroUser?.user_id) ownerUserId = parceiroUser.user_id;
      }
      if (ownerUserId === '00000000-0000-0000-0000-000000000000') {
        const { data: adminRole } = await supabase
          .from('user_roles')
          .select('user_id, created_at')
          .eq('role', 'admin')
          .order('created_at', { ascending: true })
          .limit(1)
          .maybeSingle();
        if (adminRole?.user_id) ownerUserId = adminRole.user_id;
      }

      const empresaInsert: any = {
        user_id: ownerUserId,
        razao_social,
        nome_fantasia: nome_fantasia || razao_social,
        tipo_pessoa: tipoPessoa,
        uf: uf || 'SP',
        municipio: municipio || 'SAO PAULO',
        codigo_municipio: codigo_municipio || '3550308',
        regime_tributario: regimeTributario,
        logradouro: body.logradouro || null,
        numero: body.numero || null,
        complemento: body.complemento || null,
        bairro: body.bairro || null,
        cep: body.cep ? String(body.cep).replace(/\D/g, '') : null,
        telefone: body.telefone ? String(body.telefone).replace(/\D/g, '') : null,
        ambiente: 'homologacao',
      };
      if (parceiroId) empresaInsert.parceiro_id = parceiroId;
      if (tipoPessoa === 'PF') {
        empresaInsert.cpf = cnpjClean;
        empresaInsert.inscricao_estadual = inscricao_estadual || null;
      } else {
        empresaInsert.cnpj = cnpjClean;
        empresaInsert.inscricao_estadual = inscricao_estadual || null;
      }

      const { data: novaEmpresa, error: empresaError } = await supabase
        .from('empresas')
        .insert(empresaInsert)
        .select('id, razao_social, ambiente, created_at')
        .single();

      if (empresaError) {
        console.error('Register empresa error:', empresaError);
        return new Response(
          JSON.stringify({ success: false, error: 'Erro ao cadastrar empresa.', details: empresaError.message }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Generate API token
      const token = `sk_live_${crypto.randomUUID()}`;
      const tokenPrefix = token.substring(0, 16);
      const newTokenHash = await hashToken(token);

      // Escopo completo padrão (nunca reduzir no cadastro automático)
      const PERMISSOES_FULL = [
        'emitir_nfe', 'emitir_nfce', 'emitir_mdfe', 'emitir_cte', 'emitir_nfse',
        'emitir', 'consultar', 'cancelar', 'inutilizar', 'manifestar', 'gerenciar',
        'reprocessar',
      ];
      const permissoesSolicitadas: string[] = Array.isArray(body.permissoes)
        ? body.permissoes
        : Array.isArray(body.permissions)
          ? body.permissions
          : [];
      const permissoesToken = Array.from(
        new Set([...PERMISSOES_FULL, ...permissoesSolicitadas.filter((p) => typeof p === 'string' && p.trim())])
      );

      const { error: tokenInsertError } = await supabase
        .from('tokens_api')
        .insert({
          empresa_id: novaEmpresa.id,
          nome: `Token principal - ${razao_social}`,
          token_hash: newTokenHash,
          token_prefix: tokenPrefix,
          permissoes: permissoesToken,
          status: 'ativo',
        });


      if (tokenInsertError) {
        console.error('Register token error:', tokenInsertError);
        return new Response(
          JSON.stringify({ success: false, error: 'Empresa criada, mas falha ao gerar token.', code: 'TOKEN_ERROR', details: tokenInsertError.message, data: { empresa_id: novaEmpresa.id } }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Séries fiscais NÃO são mais criadas automaticamente no cadastro da empresa.
      // O usuário cadastra manualmente as séries que irá usar em Empresas > Séries.


      return new Response(
        JSON.stringify({
          success: true,
          data: {
            api_key: token,
            permissoes: permissoesToken,
            permissions: permissoesToken,
            cnpj: cnpjClean,
            razao_social: novaEmpresa.razao_social,
            ambiente: novaEmpresa.ambiente,
            empresa_id: novaEmpresa.id,
            created_at: novaEmpresa.created_at,
            message: 'Empresa registrada com sucesso. Guarde a api_key, ela não será exibida novamente.',
          },

        }),
        { status: 201, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // ===== PUBLIC ENDPOINT: POST /nfe-api/tokens/create =====
    if (req.method === 'POST' && subPath === 'tokens/create') {
      const body = await req.json();
      const { cnpj, api_key_master, nome, permissoes: novasPermissoes, expires_at } = body;

      if (!api_key_master || !nome) {
        return new Response(
          JSON.stringify({ success: false, error: 'Campos api_key_master e nome são obrigatórios.', code: 'VALIDATION_ERROR' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Validate master token
      const masterHash = await hashToken(api_key_master);
      const { data: masterData } = await supabase
        .rpc('validar_token_api', { p_token_hash: masterHash });

      if (!masterData || masterData.length === 0) {
        return new Response(
          JSON.stringify({ success: false, error: 'api_key_master inválida ou expirada.', code: 'AUTH_INVALID' }),
          { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const master = masterData[0];
      if (!master.permissoes.includes('gerenciar') && !master.permissoes.includes('admin')) {
        return new Response(
          JSON.stringify({ success: false, error: 'Token master não possui permissão de gerenciamento.', code: 'PERMISSION_DENIED' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const permissoesValidas = ['emitir_nfce', 'emitir_nfe', 'emitir', 'consultar', 'cancelar', 'reprocessar', 'gerenciar'];
      const permissoesFinais = (novasPermissoes || ['emitir_nfce', 'emitir_nfe', 'consultar']).filter(
        (p: string) => permissoesValidas.includes(p)
      );

      const newToken = `nfce_${crypto.randomUUID().replace(/-/g, '')}`;
      const newPrefix = newToken.substring(0, 12);
      const newHash = await hashToken(newToken);

      const insertData: any = {
        empresa_id: master.empresa_id,
        nome,
        token_hash: newHash,
        token_prefix: newPrefix,
        permissoes: permissoesFinais,
        status: 'ativo',
      };
      if (expires_at) insertData.expires_at = expires_at;

      const { data: createdToken, error: createError } = await supabase
        .from('tokens_api')
        .insert(insertData)
        .select('id, nome, token_prefix, permissoes, status, created_at, expires_at')
        .single();

      if (createError) {
        return new Response(
          JSON.stringify({ success: false, error: 'Erro ao criar token.', details: createError.message }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            ...createdToken,
            token: newToken,
            message: 'Token criado com sucesso. Guarde-o em local seguro.',
          },
        }),
        { status: 201, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Validate API Key (all other endpoints require it)
    const apiKey = req.headers.get('x-api-key') || req.headers.get('authorization')?.replace('Bearer ', '');

    if (!apiKey) {
      return new Response(
        JSON.stringify({ error: 'API key required', code: 'AUTH_REQUIRED' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const tokenHash = await hashToken(apiKey);
    const tokenData = await validarTokenCached(supabase, tokenHash);

    if (!tokenData) {
      return new Response(
        JSON.stringify({ error: 'Invalid or expired API key', code: 'AUTH_INVALID' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const { token_id, empresa_id, ambiente } = tokenData[0];
    let permissoes: string[] = Array.isArray(tokenData[0].permissoes) ? [...tokenData[0].permissoes] : [];
    // Compat: tokens gerados pelo migration-export antigo usavam nfe.emitir / nfce.emitir
    const aliasPairs: Array<[string, string[]]> = [
      ['nfe.emitir', ['emitir_nfe', 'emitir']],
      ['nfe.consultar', ['consultar']],
      ['nfe.cancelar', ['cancelar']],
      ['nfce.emitir', ['emitir_nfce', 'emitir']],
      ['nfce.consultar', ['consultar']],
      ['nfce.cancelar', ['cancelar']],
      ['nfce.inutilizar', ['inutilizar', 'cancelar']],
      ['mdfe.emitir', ['emitir_mdfe', 'emitir']],
      ['mdfe.consultar', ['consultar']],
      ['mdfe.encerrar', ['cancelar']],
      ['dfe.consultar', ['consultar']],
      ['dfe.manifestar', ['manifestar']],
    ];
    for (const [dotted, legacy] of aliasPairs) {
      if (permissoes.includes(dotted)) {
        for (const p of legacy) {
          if (!permissoes.includes(p)) permissoes.push(p);
        }
      }
    }

    marcarUltimoUso(supabase, token_id, req.headers.get('x-forwarded-for') || 'unknown');


    const method = req.method;

    // ===== POST /nfe-api/certificado - Upload certificado digital =====
    if (method === 'POST' && subPath === 'certificado') {
      const body = await req.json();
      const r = await saveCertificadoAtomico(supabase, empresa_id, body?.certificado_base64, body?.senha);
      return new Response(
        JSON.stringify(r.ok ? { success: true, data: r.data } : { success: false, error: r.error, code: r.code }),
        { status: r.status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // ===== GET /nfe-api/certificado/status - Consulta status do certificado =====
    if (method === 'GET' && (subPath === 'certificado/status' || subPath === 'certificado')) {
      const { data: cert } = await supabase
        .from('certificados_digitais')
        .select('*')
        .eq('empresa_id', empresa_id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!cert) {
        return new Response(
          JSON.stringify({ success: false, error: 'Nenhum certificado digital configurado' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const now = new Date();
      const validade = new Date(cert.data_vencimento);
      const diasRestantes = Math.ceil((validade.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
      
      let status = 'ativo';
      if (diasRestantes <= 0) status = 'expirado';
      else if (diasRestantes <= 30) status = 'proximo_vencimento';

      const { data: empInfo2 } = await supabase
        .from('empresas')
        .select('razao_social')
        .eq('id', empresa_id)
        .single();

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            titular: empInfo2?.razao_social || 'N/A',
            cnpj: cert.cnpj_certificado,
            validade: validade.toISOString(),
            expira_em: diasRestantes > 0 ? `${diasRestantes} dias` : 'Expirado',
            dias_restantes: diasRestantes,
            status,
            emissor: cert.emissor,
            tipo: cert.tipo,
          },
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // POST /nfe-api - Emit new NF-e
    if (method === 'POST' && pathParts.length === 1 && pathParts[0] === 'nfe-api') {
      if (!permissoes.includes('emitir') && !permissoes.includes('emitir_nfe')) {
        return new Response(
          JSON.stringify({ error: 'Permission denied', code: 'PERMISSION_DENIED' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const payload: NFePayload = await req.json();

      // ===== Trava de ambiente: o payload pede HOMOLOGAÇÃO mas o token é de PRODUÇÃO => recusa (evita emitir de verdade sem querer) =====
      {
        const brutoAmb = String((payload as any)?.ambiente ?? (payload as any)?.tpAmb ?? (payload as any)?.tp_amb ?? '')
          .trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
        const pedeHomologacao = brutoAmb === '2' || brutoAmb === 'hom' || brutoAmb.startsWith('homolog');
        if (pedeHomologacao && String(ambiente) === 'producao') {
          return new Response(
            JSON.stringify({
              success: false,
              error: 'Ambiente divergente: o pedido pede HOMOLOGAÇÃO, mas o token da API é de PRODUÇÃO. Nada foi emitido. Use o token de homologação ou remova/ajuste o campo "ambiente".',
              code: 'AMBIENTE_DIVERGENTE',
              ambiente_pedido: 'homologacao',
              ambiente_token: 'producao',
            }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
      }

      payload.itens = (payload.itens || []).map((item: any) => normalizeReformaPayloadItem({
        ...item,
        codigo: String(item.codigo ?? item.cProd ?? item.codigo_produto ?? item.cod_produto ?? '').trim(),
        descricao: String(item.descricao ?? item.xProd ?? item.descricao_produto ?? item.nome_produto ?? item.produto ?? '').trim(),
        unidade: String(item.unidade ?? item.uCom ?? item.uTrib ?? 'UN').trim(),
        quantidade: Number(item.quantidade ?? item.qCom ?? item.qTrib ?? 0),
        valor_unitario: Number(item.valor_unitario ?? item.vUnCom ?? item.vUnTrib ?? 0),
      })) as NFePayload['itens'];

      if (!payload.itens || payload.itens.length === 0) {
        return new Response(
          JSON.stringify({ error: 'Items are required', code: 'VALIDATION_ERROR' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const { data: empresaData } = await supabase
        .from('empresas')
        .select('serie_nfe, uf, regime_tributario')
        .eq('id', empresa_id)
        .single();

      // ===== Validação prévia por item (CST/CSOSN) =====
      const isSimples = empresaData?.regime_tributario === 'simples_nacional' || empresaData?.regime_tributario === 'mei' || empresaData?.regime_tributario === 'simples_excesso';
      const erros: Array<{ item: number; campo: string; mensagem: string }> = [];
      payload.itens.forEach((it, idx) => {
        const n = idx + 1;
        const req = (cond: boolean, campo: string, msg: string) => {
          if (!cond) erros.push({ item: n, campo, mensagem: msg });
        };
        // Campos básicos universais
        req(!!String(it.codigo || '').trim(), 'codigo', 'Código do produto é obrigatório');
        const descricaoProduto = String(it.descricao || '').trim();
        req(!!descricaoProduto, 'descricao', 'Descrição do produto é obrigatória');
        const forbiddenTestProductPattern = new RegExp(['produto', 'teste'].join('\\s*'), 'i');
        req(!forbiddenTestProductPattern.test(descricaoProduto), 'descricao', 'Descrição genérica de teste é proibida; envie a descrição real do item');
        req(!!it.cfop, 'cfop', 'CFOP é obrigatório');
        req(!!it.unidade, 'unidade', 'Unidade comercial é obrigatória');
        req((it.quantidade ?? 0) > 0, 'quantidade', 'Quantidade deve ser > 0');
        req((it.valor_unitario ?? 0) >= 0, 'valor_unitario', 'Valor unitário inválido');

        if (isSimples) {
          if (it.cst_icms) erros.push({ item: n, campo: 'cst_icms', mensagem: 'Empresa do Simples deve usar CSOSN, não CST' });
          req(!!it.csosn, 'csosn', 'CSOSN é obrigatório para Simples Nacional');
          const csosn = String(it.csosn || '');
          if (['101','201','900'].includes(csosn)) {
            req((it.p_cred_sn ?? 0) > 0, 'p_cred_sn', `CSOSN ${csosn} exige p_cred_sn (% crédito SN)`);
          }
          if (['201','202','203'].includes(csosn)) {
            req((it.base_calculo_icms_st ?? 0) > 0, 'base_calculo_icms_st', `CSOSN ${csosn} exige base de cálculo ST`);
            req((it.aliquota_icms_st ?? 0) > 0, 'aliquota_icms_st', `CSOSN ${csosn} exige alíquota ICMS-ST`);
          }
        } else {
          if (it.csosn) erros.push({ item: n, campo: 'csosn', mensagem: 'Regime Normal deve usar CST, não CSOSN' });
          req(!!it.cst_icms, 'cst_icms', 'CST ICMS é obrigatório para Regime Normal');
          const cst = String(it.cst_icms || '');
          if (['00','10','20','51','70','90'].includes(cst)) {
            req((it.base_calculo_icms ?? 0) > 0 || (it.aliquota_icms ?? 0) === 0, 'base_calculo_icms', `CST ${cst} exige base de cálculo ICMS`);
            // CST 51 (diferimento): alíquota 0 é válida (ex.: transferência entre estabelecimentos, vBC/pICMS zerados);
            // o motor (fiscal_guard_cst51) zera/recalcula o grupo conforme o diferimento.
            if (cst !== '51') req((it.aliquota_icms ?? 0) > 0, 'aliquota_icms', `CST ${cst} exige alíquota ICMS`);
          }
          if (['20','70'].includes(cst)) {
            req((it.p_red_bc ?? 0) > 0, 'p_red_bc', `CST ${cst} exige % redução de BC (p_red_bc)`);
          }
          if (cst === '51') {
            req((it.p_diferimento ?? 0) > 0, 'p_diferimento', 'CST 51 exige % de diferimento (p_diferimento)');
          }
          if (['10','30','70','90'].includes(cst) && ((it as any).base_calculo_icms_st ?? 0) > 0) {
            req((it.aliquota_icms_st ?? 0) > 0, 'aliquota_icms_st', `CST ${cst} com ST exige alíquota ICMS-ST`);
          }
        }
        // PIS/COFINS
        const cstPis = String(it.cst_pis || '');
        if (['01','02','03','04','05'].includes(cstPis)) {
          req((it.aliquota_pis ?? 0) > 0, 'aliquota_pis', `CST PIS ${cstPis} exige alíquota PIS`);
        }
        const cstCof = String(it.cst_cofins || '');
        if (['01','02','03','04','05'].includes(cstCof)) {
          req((it.aliquota_cofins ?? 0) > 0, 'aliquota_cofins', `CST COFINS ${cstCof} exige alíquota COFINS`);
        }
      });
      if (erros.length > 0) {
        return new Response(
          JSON.stringify({ error: 'Validação prévia falhou', code: 'VALIDATION_ERROR', erros }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // ===== Destinatário: aceita formatos alternativos e, em PRODUÇÃO, recusa na hora se faltar campo exigido pela SEFAZ =====
      normalizarDestinatarioNfe(payload);
      if (String(ambiente) === 'producao') {
        const errosDest = validarDestinatarioNfe(payload);
        if (errosDest.length > 0) {
          return new Response(
            JSON.stringify({
              success: false,
              error: 'Destinatário incompleto: ' + errosDest.map((e) => e.campo.replace('destinatario.', '')).join(', '),
              code: 'VALIDATION_ERROR',
              erros: errosDest,
            }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
      }

      // ===== Validação de CFOP e derivação de tpNF =====
      const { tpNF: tpNFDerivado, cfops: cfopsUsados, erro: erroCfop } = derivarTpNF(payload.itens);
      if (erroCfop) {
        return new Response(
          JSON.stringify({ error: erroCfop, code: 'VALIDATION_ERROR', cfops: cfopsUsados }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const tpNF = payload.tp_nf !== undefined && payload.tp_nf !== null ? payload.tp_nf : tpNFDerivado!;
      // Se o integrador enviou tp_nf explicitamente com CFOP de grupo oposto, aceitamos
      // (responsabilidade do integrador), mas logamos aviso.
      if (payload.tp_nf !== undefined && payload.tp_nf !== null && tpNFDerivado !== null && payload.tp_nf !== tpNFDerivado) {
        console.warn(`[nfe-api] tp_nf=${payload.tp_nf} diverge do CFOP (tpNF derivado=${tpNFDerivado}); aceitando valor enviado pelo integrador`);
      }
      payload.tp_nf = tpNF;

      // Série canônica (evita contador paralelo "1" vs "001")
      const serieNfe = normalizeSerieFiscal(
        payload.serie || empresaData?.serie_nfe || '1',
      );
      payload.serie = serieNfe;

      await syncSerieNumeroAtual(supabase, empresa_id, serieNfe);

      // Permite que o ERP envie body.numero explicitamente (reuso de número rejeitado).
      // Valida que o número não está em uso por NF-e autorizada na mesma série.
      let numeroData: string | null = null;
      const numeroExplicitoRaw = (payload as any).numero;
      if (numeroExplicitoRaw !== undefined && numeroExplicitoRaw !== null && String(numeroExplicitoRaw).trim() !== '') {
        const nExp = parseInt(String(numeroExplicitoRaw).replace(/\D/g, ''), 10);
        if (!Number.isFinite(nExp) || nExp <= 0) {
          return new Response(
            JSON.stringify({ error: 'numero inválido', code: 'VALIDATION_ERROR' }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
        // checa colisão com NF-e autorizada/cancelada na mesma série
        const { data: collision } = await supabase
          .from('nfe')
          .select('id, status')
          .eq('empresa_id', empresa_id)
          .in('serie', serieAliases(serieNfe))
          .eq('numero', String(nExp).padStart(9, '0'))
          .in('status', ['autorizada', 'autorizado', 'cancelada'])
          .maybeSingle();
        if (collision) {
          return new Response(
            JSON.stringify({ error: `Número ${nExp} já consumido por NF-e ${collision.status}`, code: 'NUMERO_EM_USO' }),
            { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
        numeroData = String(nExp).padStart(9, '0');
        // Se este número estava no pool de liberados, marca como consumido
        await supabase
          .from('series_numeros_liberados')
          .delete()
          .eq('empresa_id', empresa_id)
          .eq('tipo', 'nfe')
          .eq('serie', serieNfe)
          .eq('numero', nExp);
        // Mantém series_fiscais.numero_atual >= nExp para não regredir contador
        try {
          const { data: sfRow } = await supabase
            .from('series_fiscais')
            .select('id, numero_atual')
            .eq('empresa_id', empresa_id).eq('tipo', 'nfe').eq('serie', serieNfe)
            .maybeSingle();
          if (sfRow && (sfRow.numero_atual ?? 0) < nExp) {
            await supabase.from('series_fiscais').update({ numero_atual: nExp, updated_at: new Date().toISOString() }).eq('id', sfRow.id);
          }
        } catch { /* não bloqueia */ }
      } else {
        const { data: nrData, error: numeroError } = await supabase
          .rpc('gerar_numero_nfe', { p_empresa_id: empresa_id, p_serie: serieNfe });
        if (numeroError) {
          console.error('gerar_numero_nfe error:', JSON.stringify(numeroError));
          return new Response(
            JSON.stringify({ error: 'Failed to generate NF-e number', code: 'INTERNAL_ERROR', details: numeroError.message }),
            { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
        numeroData = nrData as unknown as string;
      }

      // empresaData already fetched above

      let valorProdutos = 0, valorIcms = 0, valorIpi = 0, valorPis = 0, valorCofins = 0;
      let valorIbsUfTotal = 0, valorIbsMunTotal = 0, valorCbsTotal = 0, valorIsTotal = 0;
      let valorDifIbsUfTotal = 0, valorDifIbsMunTotal = 0, valorDifCbsTotal = 0;
      let valorDevTribIbsUfTotal = 0, valorDevTribIbsMunTotal = 0, valorDevTribCbsTotal = 0;

      for (const item of payload.itens) {
        const valorItem = item.quantidade * item.valor_unitario;
        valorProdutos += valorItem;
        valorIcms += valorIcmsItem(item, valorItem);
        valorIpi += valorItem * (item.aliquota_ipi || 0) / 100;
        valorPis += valorItem * (item.aliquota_pis || 0) / 100;
        valorCofins += valorItem * (item.aliquota_cofins || 0) / 100;
        // IBS/CBS/IS
        const vbcIbsCbs = item.vbc_ibs_cbs ?? valorItem;
        const aliqIbsUf = item.p_aliq_efet_ibs_uf || item.aliquota_ibs_uf || 0;
        const aliqIbsMun = item.p_aliq_efet_ibs_mun || item.aliquota_ibs_mun || 0;
        const aliqCbs = item.p_aliq_efet_cbs || item.aliquota_cbs || 0;
        valorIbsUfTotal += vbcIbsCbs * aliqIbsUf / 100;
        valorIbsMunTotal += vbcIbsCbs * aliqIbsMun / 100;
        valorCbsTotal += vbcIbsCbs * aliqCbs / 100;
        valorDifIbsUfTotal += item.valor_dif_ibs_uf || 0;
        valorDifIbsMunTotal += item.valor_dif_ibs_mun || 0;
        valorDifCbsTotal += item.valor_dif_cbs || 0;
        valorDevTribIbsUfTotal += item.valor_dev_trib_ibs_uf || 0;
        valorDevTribIbsMunTotal += item.valor_dev_trib_ibs_mun || 0;
        valorDevTribCbsTotal += item.valor_dev_trib_cbs || 0;
        valorIsTotal += (item.vbc_is || 0) * (item.aliquota_is || 0) / 100;
      }

      const valorTotal = valorProdutos - (payload.valor_desconto || 0) + (payload.valor_frete || 0)
        + (payload.valor_seguro || 0) + (payload.valor_outras_despesas || 0) + valorIpi;

      const dest = payload.destinatario || {};

      // Data/hora de emissão retroativa informada pelo cliente (se houver)
      const { dhEmi: dhEmiCliente, dhSaiEnt: dhSaiEntCliente } = extrairDatasCliente(payload);
      if (dhEmiCliente) {
        console.log(`[nfe-api] dhEmi informado pelo cliente: ${dhEmiCliente}${dhSaiEntCliente ? ` | dhSaiEnt: ${dhSaiEntCliente}` : ''}`);
      }
      const payloadPersistido: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
      if (dhEmiCliente) payloadPersistido.dhEmi = dhEmiCliente;
      if (dhSaiEntCliente) payloadPersistido.dhSaiEnt = dhSaiEntCliente;

      const { data: nfeData, error: nfeError } = await supabase
        .from('nfe')
        .insert({
          empresa_id,
          token_api_id: token_id,
          numero: numeroData,
          serie: serieNfe,
          status: 'pendente',
          ambiente,
          ...(dhEmiCliente ? { data_emissao: dhEmiCliente } : {}),
          ...(dhSaiEntCliente ? { dh_sai_ent: dhSaiEntCliente } : {}),
          valor_total: valorTotal,
          valor_produtos: valorProdutos,
          valor_desconto: payload.valor_desconto || 0,
          valor_frete: payload.valor_frete || 0,
          valor_seguro: payload.valor_seguro || 0,
          valor_outras_despesas: payload.valor_outras_despesas || 0,
          valor_icms: valorIcms,
          valor_ipi: valorIpi,
          valor_pis: valorPis,
          valor_cofins: valorCofins,
          payload_entrada: payloadPersistido,

          external_id: payload.external_id,
          natureza_operacao: payload.natureza_operacao || 'VENDA',
          finalidade: payload.finalidade || '1',
          modalidade_frete: String(payload.modalidade_frete ?? '9'),
          tp_nf: payload.tp_nf ?? null,
          dest_cpf_cnpj: dest.cpf_cnpj?.replace(/\D/g, '') || null,
          dest_nome: dest.nome,
          dest_ie: dest.ie?.replace(/\D/g, '') || null,
          dest_email: dest.email,
          dest_logradouro: dest.logradouro,
          dest_numero: dest.numero,
          dest_complemento: dest.complemento,
          dest_bairro: dest.bairro,
          dest_municipio: dest.municipio,
          dest_codigo_municipio: dest.codigo_municipio,
          dest_uf: dest.uf,
          dest_cep: dest.cep,
          dest_telefone: dest.telefone,
          // Reforma Tributária
          d_prev_entrega: payload.d_prev_entrega || null,
          c_mun_fg_ibs: payload.c_mun_fg_ibs || null,
          tp_nf_debito: payload.tp_nf_debito || null,
          tp_nf_credito: payload.tp_nf_credito || null,
          ind_intermed: payload.ind_intermed ?? null,
          tp_ente_gov: payload.tp_ente_gov ?? null,
          tp_oper_gov: payload.tp_oper_gov ?? null,
          p_redutor_gov: payload.p_redutor_gov || 0,
          valor_ibs_uf_total: valorIbsUfTotal,
          valor_ibs_mun_total: valorIbsMunTotal,
          valor_cbs_total: valorCbsTotal,
          valor_is_total: valorIsTotal,
          valor_dif_ibs_uf_total: valorDifIbsUfTotal,
          valor_dif_ibs_mun_total: valorDifIbsMunTotal,
          valor_dif_cbs_total: valorDifCbsTotal,
          valor_dev_trib_ibs_uf_total: valorDevTribIbsUfTotal,
          valor_dev_trib_ibs_mun_total: valorDevTribIbsMunTotal,
          valor_dev_trib_cbs_total: valorDevTribCbsTotal,
        })
        .select('id, numero, serie, status, created_at')
        .single();

      if (nfeError) {
        return new Response(
          JSON.stringify({ error: 'Failed to create NF-e', code: 'INTERNAL_ERROR', details: nfeError.message }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Insert items with IBS/CBS/IS fields
      const itensToInsert = payload.itens.map((item, index) => {
        const valorItem = item.quantidade * item.valor_unitario;
        const baseIcms = baseIcmsItem(item, valorItem);
        const valorIcmsDoItem = valorIcmsItem(item, valorItem);
        const vbcIbsCbs = item.vbc_ibs_cbs ?? valorItem;
        const aliqIbsUf = item.p_aliq_efet_ibs_uf || item.aliquota_ibs_uf || 0;
        const aliqIbsMun = item.p_aliq_efet_ibs_mun || item.aliquota_ibs_mun || 0;
        const aliqCbs = item.p_aliq_efet_cbs || item.aliquota_cbs || 0;
        return {
          nfe_id: nfeData.id,
          numero_item: index + 1,
          codigo_produto: item.codigo,
          ...(() => { const g = resolverGtin([item as any]); return { cean: g.cean, cean_trib: g.cean_trib }; })(),
          descricao: item.descricao,
          ncm: item.ncm,
          cfop: item.cfop,
          unidade: item.unidade,
          quantidade: item.quantidade,
          valor_unitario: item.valor_unitario,
          valor_total: valorItem,
          cst_icms: item.cst_icms,
          csosn: item.csosn,
          aliquota_icms: item.aliquota_icms || 0,
          base_calculo_icms: baseIcms,
          valor_icms: valorIcmsDoItem,
          aliquota_fcp: item.aliquota_fcp || 0,
          valor_fcp: baseIcms * (item.aliquota_fcp || 0) / 100,
          base_calculo_icms_st: item.base_calculo_icms_st || 0,
          aliquota_icms_st: item.aliquota_icms_st || 0,
          mva_icms_st: item.mva_icms_st || 0,
          valor_icms_st: (item.base_calculo_icms_st || 0) * (item.aliquota_icms_st || 0) / 100,
          cst_ipi: item.cst_ipi,
          aliquota_ipi: item.aliquota_ipi || 0,
          base_calculo_ipi: item.base_calculo_ipi || valorItem,
          valor_ipi: (item.base_calculo_ipi || valorItem) * (item.aliquota_ipi || 0) / 100,
          cst_pis: item.cst_pis,
          aliquota_pis: item.aliquota_pis || 0,
          base_calculo_pis: item.base_calculo_pis || valorItem,
          valor_pis: (item.base_calculo_pis || valorItem) * (item.aliquota_pis || 0) / 100,
          cst_cofins: item.cst_cofins,
          aliquota_cofins: item.aliquota_cofins || 0,
          base_calculo_cofins: item.base_calculo_cofins || valorItem,
          valor_cofins: (item.base_calculo_cofins || valorItem) * (item.aliquota_cofins || 0) / 100,
          // Campos opcionais para CSTs específicos
          p_red_bc: item.p_red_bc || 0,
          p_red_bc_st: item.p_red_bc_st || 0,
          p_diferimento: item.p_diferimento || 0,
          valor_icms_op: item.valor_icms_op || 0,
          valor_icms_dif: item.valor_icms_dif || 0,
          mod_bc: item.mod_bc || null,
          mod_bc_st: item.mod_bc_st || null,
          motivo_desoneracao: item.motivo_desoneracao || null,
          valor_icms_desonerado: item.valor_icms_desonerado || 0,
          p_cred_sn: item.p_cred_sn || 0,
          valor_cred_icms_sn: item.valor_cred_icms_sn || 0,
          // IBS/CBS
          cst_ibs_cbs: item.cst_ibs_cbs || null,
          c_class_trib: item.c_class_trib || null,
          vbc_ibs_cbs: vbcIbsCbs,
          aliquota_ibs_uf: item.aliquota_ibs_uf || 0,
          valor_ibs_uf: vbcIbsCbs * aliqIbsUf / 100,
          p_red_aliq_ibs_uf: item.p_red_aliq_ibs_uf || 0,
          p_aliq_efet_ibs_uf: aliqIbsUf,
          valor_dif_ibs_uf: item.valor_dif_ibs_uf || 0,
          valor_dev_trib_ibs_uf: item.valor_dev_trib_ibs_uf || 0,
          aliquota_ibs_mun: item.aliquota_ibs_mun || 0,
          valor_ibs_mun: vbcIbsCbs * aliqIbsMun / 100,
          p_red_aliq_ibs_mun: item.p_red_aliq_ibs_mun || 0,
          p_aliq_efet_ibs_mun: aliqIbsMun,
          valor_dif_ibs_mun: item.valor_dif_ibs_mun || 0,
          valor_dev_trib_ibs_mun: item.valor_dev_trib_ibs_mun || 0,
          aliquota_cbs: item.aliquota_cbs || 0,
          valor_cbs: vbcIbsCbs * aliqCbs / 100,
          p_red_aliq_cbs: item.p_red_aliq_cbs || 0,
          p_aliq_efet_cbs: aliqCbs,
          valor_dif_cbs: item.valor_dif_cbs || 0,
          valor_dev_trib_cbs: item.valor_dev_trib_cbs || 0,
          ind_doacao: item.ind_doacao ?? null,
          ind_bem_movel_usado: item.ind_bem_movel_usado ?? null,
          // Imposto Seletivo
          cst_is: item.cst_is || null,
          c_class_trib_is: item.c_class_trib_is || null,
          vbc_is: item.vbc_is || 0,
          aliquota_is: item.aliquota_is || 0,
          valor_is: (item.vbc_is || 0) * (item.aliquota_is || 0) / 100,
        };
      });

      await supabase.from('nfe_itens').insert(itensToInsert);

      // Add to processing queue as fallback
      await supabase.from('fila_processamento_nfe').insert({
        nfe_id: nfeData.id,
        prioridade: 5
      });

      // Log
      await supabase.rpc('registrar_log', {
        p_empresa_id: empresa_id,
        p_nfce_id: nfeData.id, // reusing the param name
        p_token_api_id: token_id,
        p_tipo: 'info',
        p_categoria: 'api',
        p_mensagem: `NF-e ${nfeData.numero} criada via API`,
        p_detalhes: { external_id: payload.external_id, valor_total: valorTotal, tipo: 'nfe' },
        p_ip_origem: req.headers.get('x-forwarded-for')
      });

      const deferTransmit = shouldDeferTransmit(payload);

      // Emit synchronously via fiscal-api (omitido quando cliente pede só gerar XML / transmitir depois)
      let emitResult: any = null;
      if (!deferTransmit) {
        try {
          const { data: fiscalResult, error: fiscalError } = await supabase.functions.invoke('fiscal-api', {
            body: { action: 'emit_nfe', nfe_id: nfeData.id },
          });

          if (!fiscalError && fiscalResult?.success) {
            emitResult = fiscalResult.data;
            if (!['processando', 'pendente'].includes(String(fiscalResult.data?.status || ''))) {
              await supabase.from('fila_processamento_nfe').delete().eq('nfe_id', nfeData.id);
            }
          } else {
            console.warn('Sync emit NF-e failed, queue will retry:', fiscalError?.message || fiscalResult?.error);
          }
        } catch (emitErr: any) {
          console.warn('Sync emit NF-e exception, queue will retry:', emitErr.message);
        }
      } else {
        console.log(`[nfe-api] Emissão adiada (pendente) NF-e ${nfeData.numero} — aguardando reprocessar/transmitir`);
      }

      // Se a emissão síncrona não concluiu (ex.: rejeição da SEFAZ), devolve o estado REAL da nota, nunca o "pendente" antigo.
      if (!emitResult && !deferTransmit) {
        try {
          const { data: atual } = await supabase
            .from('nfe')
            .select('id, numero, serie, status, ambiente, chave_acesso, protocolo, motivo_retorno, erro_processamento, valor_total, created_at')
            .eq('id', nfeData.id)
            .maybeSingle();
          if (atual) {
            let detalhe: any = null;
            try { detalhe = atual.motivo_retorno ? JSON.parse(atual.motivo_retorno) : null; } catch { /* texto simples */ }
            const falhou = ['rejeitada', 'erro', 'denegada'].includes(String(atual.status));
            emitResult = {
              id: atual.id, numero: atual.numero, serie: atual.serie, status: atual.status, ambiente: atual.ambiente,
              chave_acesso: atual.chave_acesso ?? null, protocolo: atual.protocolo ?? null,
              valor_total: atual.valor_total, created_at: atual.created_at,
              ...(falhou ? {
                erro: detalhe?.erro ?? detalhe?.xMotivo ?? atual.erro_processamento ?? atual.motivo_retorno ?? 'Nota rejeitada',
                cStat: detalhe?.cStat ?? null,
                xMotivo: detalhe?.xMotivo ?? null,
                motivo_retorno: atual.motivo_retorno ?? null,
              } : {}),
            };
          }
        } catch (relerErr: any) {
          console.warn('[nfe-api] não foi possível reler a NF-e após emissão síncrona:', relerErr?.message);
        }
      }

      const responseData = emitResult || {
        id: nfeData.id,
        numero: nfeData.numero,
        serie: nfeData.serie,
        status: nfeData.status,
        ambiente,
        valor_total: valorTotal,
        created_at: nfeData.created_at
      };

      return new Response(
        JSON.stringify({ success: true, data: responseData }),
        { status: 201, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // GET /nfe-api/:id - Get NF-e status
    if (method === 'GET' && pathParts.length === 2 && pathParts[0] === 'nfe-api') {
      if (!permissoes.includes('consultar')) {
        return new Response(
          JSON.stringify({ error: 'Permission denied', code: 'PERMISSION_DENIED' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const nfeId = pathParts[1];
      const { data: nfeData } = await supabase
        .from('nfe')
        .select(`
          id, numero, serie, chave_acesso, status, ambiente,
          data_emissao, valor_total, protocolo, codigo_retorno,
          motivo_retorno, data_autorizacao, external_id,
          natureza_operacao, dest_nome, dest_cpf_cnpj,
          valor_produtos, valor_desconto, valor_frete, valor_seguro, valor_outras_despesas,
          valor_icms, valor_ipi, valor_pis, valor_cofins,
          created_at, updated_at
        `)
        .eq('id', nfeId)
        .eq('empresa_id', empresa_id)
        .maybeSingle();

      if (!nfeData) {
        return new Response(
          JSON.stringify({ error: 'NF-e not found', code: 'NOT_FOUND' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Carrega itens com todos os campos fiscais (incluindo CST/CSOSN extras)
      const { data: itensData } = await supabase
        .from('nfe_itens')
        .select('*')
        .eq('nfe_id', nfeId)
        .order('numero_item', { ascending: true });

      return new Response(
        JSON.stringify({ success: true, data: { ...nfeData, itens: itensData || [] } }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // GET /nfe-api - List NF-e
    if (method === 'GET' && pathParts.length === 1 && pathParts[0] === 'nfe-api') {
      if (!permissoes.includes('consultar')) {
        return new Response(
          JSON.stringify({ error: 'Permission denied', code: 'PERMISSION_DENIED' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const status = url.searchParams.get('status');
      const dataInicio = url.searchParams.get('data_inicio');
      const dataFim = url.searchParams.get('data_fim');
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 100);
      const offset = parseInt(url.searchParams.get('offset') || '0');

      let query = supabase
        .from('nfe')
        .select(`
          id, numero, serie, chave_acesso, status, ambiente,
          data_emissao, valor_total, protocolo, external_id,
          dest_nome, natureza_operacao, created_at
        `, { count: 'exact' })
        .eq('empresa_id', empresa_id)
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);

      if (status) query = query.eq('status', status);
      if (dataInicio) query = query.gte('data_emissao', dataInicio);
      if (dataFim) query = query.lte('data_emissao', dataFim);

      const { data: nfeList, error: listError, count } = await query;

      if (listError) {
        return new Response(
          JSON.stringify({ error: 'Failed to list NF-e', code: 'INTERNAL_ERROR' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({ success: true, data: nfeList, pagination: { total: count, limit, offset } }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // POST /nfe-api/:id/cancelar
    if (method === 'POST' && pathParts.length === 3 && pathParts[0] === 'nfe-api' && pathParts[2] === 'cancelar') {
      if (!permissoes.includes('cancelar')) {
        return new Response(
          JSON.stringify({ error: 'Permission denied', code: 'PERMISSION_DENIED' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const nfeId = pathParts[1];
      const payload: CancelPayload = await req.json();

      if (!payload.justificativa || payload.justificativa.length < 15) {
        return new Response(
          JSON.stringify({ error: 'Justification must be at least 15 characters', code: 'VALIDATION_ERROR' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const { data: nfeData } = await supabase
        .from('nfe')
        .select('id, numero, status, protocolo')
        .eq('id', nfeId)
        .eq('empresa_id', empresa_id)
        .maybeSingle();

      if (!nfeData) {
        return new Response(
          JSON.stringify({ error: 'NF-e not found', code: 'NOT_FOUND' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      if (nfeData.status !== 'autorizada') {
        return new Response(
          JSON.stringify({ error: 'Only authorized NF-e can be canceled', code: 'INVALID_STATUS' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const { data: eventoData } = await supabase
        .from('nfe_eventos')
        .insert({ nfe_id: nfeId, tipo_evento: 'cancelamento', justificativa: payload.justificativa })
        .select('id')
        .single();

      // Cancel via fiscal API (SEFAZ)
      let cancelResult: any = null;
      try {
        const { data: fiscalResult, error: fiscalError } = await supabase.functions.invoke('fiscal-api', {
          body: { action: 'cancel_nfe', nfe_id: nfeId }
        });

        if (!fiscalError && fiscalResult?.success) {
          cancelResult = fiscalResult.data;
        } else {
          console.warn('Fiscal NF-e cancel failed:', fiscalError?.message || fiscalResult?.error);
          return new Response(
            JSON.stringify({ 
              error: 'Erro ao cancelar na SEFAZ', 
              code: 'SEFAZ_ERROR',
              details: fiscalResult?.error || fiscalError?.message 
            }),
            { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
      } catch (cancelErr: any) {
        console.error('NF-e Cancel exception:', cancelErr.message);
        return new Response(
          JSON.stringify({ error: 'Erro interno ao cancelar', code: 'INTERNAL_ERROR' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      await supabase.from('nfe').update({ status: 'cancelada' }).eq('id', nfeId);

      await supabase.rpc('registrar_log', {
        p_empresa_id: empresa_id,
        p_nfce_id: nfeId,
        p_token_api_id: token_id,
        p_tipo: 'info',
        p_categoria: 'api',
        p_mensagem: `Cancelamento solicitado para NF-e ${nfeData.numero}`,
        p_detalhes: { justificativa: payload.justificativa, tipo: 'nfe' },
        p_ip_origem: req.headers.get('x-forwarded-for')
      });

      // Send webhook notification for NF-e cancellation
      try {
        await supabase.functions.invoke('send-webhook', {
          body: { nfe_id: nfeId, evento: 'nfe.cancelada' }
        });
      } catch (whErr: any) {
        console.error('Webhook NF-e cancel dispatch error (non-fatal):', whErr.message);
      }


      return new Response(
        JSON.stringify({ success: true, data: { id: nfeId, evento_id: eventoData?.id, status: 'cancelada' } }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // POST /nfe-api/inutilizar - Inutilização de numeração NF-e (modelo 55)
    if (method === 'POST' && pathParts.length === 2 && pathParts[0] === 'nfe-api' && pathParts[1] === 'inutilizar') {
      if (!permissoes.includes('cancelar') && !permissoes.includes('gerenciar')) {
        return new Response(
          JSON.stringify({ error: 'Permission denied', code: 'PERMISSION_DENIED' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const inutPayload = await req.json().catch(() => ({}));
      const serie = inutPayload.serie ?? inutPayload.nSerie ?? 1;
      const numero_inicial = inutPayload.numero_inicial ?? inutPayload.nIni;
      const numero_final = inutPayload.numero_final ?? inutPayload.nFin ?? numero_inicial;
      const justificativa = (inutPayload.justificativa || '').toString().trim();
      const modelo = String(inutPayload.modelo ?? inutPayload.model ?? inutPayload.mod ?? '55').replace(/\D/g, '') === '65' ? '65' : '55';
      const action = modelo === '65' ? 'inutilizar_nfce' : 'inutilizar_nfe';
      const docLabel = modelo === '65' ? 'NFC-e' : 'NF-e';

      if (!numero_inicial || !numero_final) {
        return new Response(
          JSON.stringify({ error: 'numero_inicial e numero_final são obrigatórios', code: 'VALIDATION_ERROR' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      if (justificativa.length < 15 || justificativa.length > 255) {
        return new Response(
          JSON.stringify({ error: 'Justificativa deve ter entre 15 e 255 caracteres', code: 'VALIDATION_ERROR' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      try {
        const { data: fiscalResult, error: fiscalError } = await supabase.functions.invoke('fiscal-api', {
          body: { action, empresa_id, serie, numero_inicial, numero_final, justificativa }
        });
        if (fiscalError || !fiscalResult?.success) {
          const det = (fiscalResult as any)?.details || {};
          return new Response(
            JSON.stringify({
              error: (fiscalResult as any)?.error || `Erro ao inutilizar ${docLabel} na SEFAZ`,
              code: 'SEFAZ_ERROR',
              cStat: det?.cStat ?? null,
              xMotivo: det?.xMotivo ?? null,
              sefaz: (fiscalResult as any)?.sefaz ?? null,
              details: det,
            }),
            { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
        const d = fiscalResult.data || {};
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              status: 'inutilizada',
              cStat: d.cStat ?? '102',
              xMotivo: d.xMotivo ?? null,
              protocolo: d.protocolo ?? d.nProt ?? null,
              serie: d.serie ?? serie,
              numero_inicial: d.numero_inicial ?? numero_inicial,
              numero_final: d.numero_final ?? numero_final,
              xml_retorno: d.xml_retorno ?? null,
            }
          }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      } catch (e: any) {
        return new Response(
          JSON.stringify({ error: 'Erro interno ao inutilizar', code: 'INTERNAL_ERROR', details: e?.message }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    // POST /nfe-api/:id/cce - Carta de Correção Eletrônica

    if (method === 'POST' && pathParts.length === 3 && pathParts[0] === 'nfe-api' && pathParts[2] === 'cce') {
      if (!permissoes.includes('cancelar') && !permissoes.includes('gerenciar') && !permissoes.includes('emitir')) {
        return new Response(
          JSON.stringify({ error: 'Permission denied', code: 'PERMISSION_DENIED' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const nfeId = pathParts[1];
      const ccePayload = await req.json().catch(() => ({}));
      const correcao = (ccePayload.correcao || ccePayload.justificativa || '').toString().trim();
      const sequencia = ccePayload.sequencia ? Number(ccePayload.sequencia) : undefined;

      if (correcao.length < 15 || correcao.length > 1000) {
        return new Response(
          JSON.stringify({ error: 'Correção deve ter entre 15 e 1000 caracteres', code: 'VALIDATION_ERROR' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const { data: nfeData } = await supabase
        .from('nfe')
        .select('id, numero, status')
        .eq('id', nfeId)
        .eq('empresa_id', empresa_id)
        .maybeSingle();

      if (!nfeData) {
        return new Response(
          JSON.stringify({ error: 'NF-e not found', code: 'NOT_FOUND' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      if (nfeData.status !== 'autorizada') {
        return new Response(
          JSON.stringify({ error: 'CC-e só pode ser emitida para NF-e autorizada', code: 'INVALID_STATUS' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      try {
        const { data: fiscalResult, error: fiscalError } = await supabase.functions.invoke('fiscal-api', {
          body: { action: 'cce_nfe', nfe_id: nfeId, correcao, sequencia }
        });

        if (fiscalError || !fiscalResult?.success) {
          return new Response(
            JSON.stringify({
              error: 'Erro ao registrar CC-e na SEFAZ',
              code: 'SEFAZ_ERROR',
              details: fiscalResult?.error || fiscalError?.message
            }),
            { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        await supabase.rpc('registrar_log', {
          p_empresa_id: empresa_id,
          p_nfce_id: nfeId,
          p_token_api_id: token_id,
          p_tipo: 'sucesso',
          p_categoria: 'api',
          p_mensagem: `CC-e #${fiscalResult.data?.sequencia} registrada para NF-e ${nfeData.numero}`,
          p_detalhes: { correcao, sequencia: fiscalResult.data?.sequencia, protocolo: fiscalResult.data?.protocolo, tipo: 'nfe' },
          p_ip_origem: req.headers.get('x-forwarded-for')
        });

        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: nfeId,
              evento_id: fiscalResult.data?.id,
              sequencia: fiscalResult.data?.sequencia,
              protocolo: fiscalResult.data?.protocolo,
              cStat: fiscalResult.data?.cStat,
              motivo: fiscalResult.data?.xMotivo,
              status: 'registrada',
            }
          }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      } catch (cceErr: any) {
        console.error('CC-e exception:', cceErr.message);
        return new Response(
          JSON.stringify({ error: 'Erro interno ao registrar CC-e', code: 'INTERNAL_ERROR' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    if (method === 'POST' && pathParts.length === 3 && pathParts[0] === 'nfe-api' && pathParts[2] === 'reprocessar') {
      if (!['reprocessar', 'emitir_nfe', 'emitir', 'gerenciar'].some((p) => permissoes.includes(p))) {
        return new Response(
          JSON.stringify({ error: 'Permission denied', code: 'PERMISSION_DENIED' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const nfeId = pathParts[1];
      let reprocessBody: Record<string, unknown> = {};
      try {
        const raw = await req.text();
        if (raw?.trim()) reprocessBody = JSON.parse(raw);
      } catch { /* body opcional */ }

      const { data: nfeData } = await supabase
        .from('nfe')
        .select('id, numero, status')
        .eq('id', nfeId)
        .eq('empresa_id', empresa_id)
        .maybeSingle();

      if (!nfeData) {
        return new Response(
          JSON.stringify({ error: 'NF-e not found', code: 'NOT_FOUND' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      if (!['rejeitada', 'pendente', 'processando', 'erro'].includes(nfeData.status)) {
        return new Response(
          JSON.stringify({ error: 'NF-e não pode ser reprocessada neste status', code: 'INVALID_STATUS', status: nfeData.status }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const xmlFromBody = decodeXmlBodyField(
        reprocessBody.xml_envio ?? reprocessBody.xml ?? reprocessBody.nfe_xml ?? reprocessBody.xml_base64,
      );
      const updateFields: Record<string, unknown> = {
        status: 'pendente',
        tentativas: 0,
        erro_processamento: null,
      };
      if (xmlFromBody) {
        updateFields.xml_envio = xmlFromBody;
        console.log(`[nfe-api][reprocessar] xml_envio recebido (${xmlFromBody.length} chars) NF-e ${nfeData.numero}`);
      }

      await supabase.from('nfe').update(updateFields).eq('id', nfeId);
      await supabase.from('fila_processamento_nfe').upsert(
        { nfe_id: nfeId, tentativas: 0, proximo_processamento: new Date().toISOString(), erro_ultimo: null },
        { onConflict: 'nfe_id' },
      );

      let emitStatus = 'pendente';
      try {
        const { data: fiscalResult, error: fiscalError } = await supabase.functions.invoke('fiscal-api', {
          body: { action: 'emit_nfe', nfe_id: nfeId },
        });
        if (!fiscalError && fiscalResult?.success) {
          emitStatus = fiscalResult.data?.status || 'processando';
          if (!['processando', 'pendente'].includes(String(emitStatus))) {
            await supabase.from('fila_processamento_nfe').delete().eq('nfe_id', nfeId);
          }
        } else {
          console.warn('[nfe-api][reprocessar] fiscal-api:', fiscalError?.message || fiscalResult?.error);
        }
      } catch (e) {
        console.warn('[nfe-api][reprocessar] invoke fiscal-api:', (e as Error).message);
      }

      await supabase.rpc('registrar_log', {
        p_empresa_id: empresa_id,
        p_nfce_id: nfeId,
        p_token_api_id: token_id,
        p_tipo: 'info',
        p_categoria: 'api',
        p_mensagem: `Reprocessamento NF-e ${nfeData.numero}${xmlFromBody ? ' (XML enriquecido)' : ''}`,
        p_ip_origem: req.headers.get('x-forwarded-for'),
      });

      return new Response(
        JSON.stringify({ success: true, data: { id: nfeId, status: emitStatus, xml_atualizado: Boolean(xmlFromBody) } }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // POST /nfe-api/:id/consultar-sefaz — consulta situação na SEFAZ e atualiza registro
    if (method === 'POST' && pathParts.length === 3 && pathParts[0] === 'nfe-api' && pathParts[2] === 'consultar-sefaz') {
      if (!permissoes.includes('consultar')) {
        return new Response(
          JSON.stringify({ error: 'Permission denied', code: 'PERMISSION_DENIED' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }

      const nfeId = pathParts[1];
      const { data: nfeData } = await supabase
        .from('nfe')
        .select('id, numero, status')
        .eq('id', nfeId)
        .eq('empresa_id', empresa_id)
        .maybeSingle();

      if (!nfeData) {
        return new Response(
          JSON.stringify({ error: 'NF-e not found', code: 'NOT_FOUND' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }

      try {
        const { data: fiscalResult, error: fiscalError } = await supabase.functions.invoke('fiscal-api', {
          body: { action: 'consult_nfe_sefaz', nfe_id: nfeId },
        });

        if (fiscalError || !fiscalResult?.success) {
          const errMsg = fiscalResult?.error || fiscalError?.message || 'Falha ao consultar na SEFAZ';
          return new Response(
            JSON.stringify({ error: errMsg, details: fiscalResult?.details, code: 'SEFAZ_CONSULT_ERROR' }),
            { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
          );
        }

        await supabase.rpc('registrar_log', {
          p_empresa_id: empresa_id,
          p_nfce_id: nfeId,
          p_token_api_id: token_id,
          p_tipo: 'info',
          p_categoria: 'api',
          p_mensagem: `Consulta SEFAZ NF-e ${nfeData.numero} → ${fiscalResult.data?.status || '?'}`,
          p_detalhes: { sefaz: fiscalResult.sefaz, duplicatas: fiscalResult.duplicatas_resolvidas },
          p_ip_origem: req.headers.get('x-forwarded-for'),
        });

        return new Response(
          JSON.stringify({
            success: true,
            data: fiscalResult.data,
            sefaz: fiscalResult.sefaz,
            duplicatas_resolvidas: fiscalResult.duplicatas_resolvidas ?? 0,
            warning: fiscalResult.warning,
            reforma_ausente_no_xml: fiscalResult.reforma_ausente_no_xml,
          }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      } catch (consultErr: unknown) {
        const msg = consultErr instanceof Error ? consultErr.message : String(consultErr);
        return new Response(
          JSON.stringify({ error: 'Erro interno na consulta SEFAZ', details: msg, code: 'INTERNAL_ERROR' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }
    }

    // GET /nfe-api/:id/xml
    if (method === 'GET' && pathParts.length === 3 && pathParts[0] === 'nfe-api' && pathParts[2] === 'xml') {
      if (!permissoes.includes('consultar')) {
        return new Response(
          JSON.stringify({ error: 'Permission denied', code: 'PERMISSION_DENIED' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const nfeId = pathParts[1];
      const { data: nfeData } = await supabase
        .from('nfe')
        .select('xml_envio, xml_retorno, status')
        .eq('id', nfeId)
        .eq('empresa_id', empresa_id)
        .maybeSingle();

      if (!nfeData) {
        return new Response(
          JSON.stringify({ error: 'NF-e not found', code: 'NOT_FOUND' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const xmlRetorno = normalizeXmlResponse(nfeData.xml_retorno);
      const xmlEnvio = normalizeXmlResponse(nfeData.xml_envio);
      const xmlFinal = xmlRetorno || xmlEnvio;

      if (url.searchParams.get('raw') === '1') {
        if (!xmlFinal) {
          return new Response(
            JSON.stringify({ error: 'XML indisponível ou inválido', code: 'XML_NOT_AVAILABLE' }),
            { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
        return new Response(xmlFinal, {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/xml; charset=utf-8',
            'Content-Disposition': `attachment; filename="nfe-${nfeId}.xml"`,
          },
        });
      }

      return new Response(
        JSON.stringify({ success: true, data: { xml_envio: xmlEnvio, xml_retorno: xmlRetorno, xml: xmlFinal } }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // DELETE /nfe-api/:id — exclui NF-e não autorizada e libera o número para reuso
    if (method === 'DELETE' && pathParts.length === 2 && pathParts[0] === 'nfe-api') {
      if (!permissoes.includes('cancelar') && !permissoes.includes('gerenciar') && !permissoes.includes('emitir') && !permissoes.includes('emitir_nfe')) {
        return new Response(
          JSON.stringify({ error: 'Permission denied', code: 'PERMISSION_DENIED' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const nfeId = pathParts[1];
      const { data: nfeRow } = await supabase
        .from('nfe')
        .select('id, numero, serie, status, empresa_id')
        .eq('id', nfeId).eq('empresa_id', empresa_id).maybeSingle();
      if (!nfeRow) {
        return new Response(
          JSON.stringify({ error: 'NF-e not found', code: 'NOT_FOUND' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      if (!['pendente', 'rejeitada', 'denegada', 'erro'].includes(nfeRow.status)) {
        return new Response(
          JSON.stringify({ error: `NF-e status=${nfeRow.status} não pode ser excluída`, code: 'INVALID_STATUS' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const { data: rpcRes, error: rpcErr } = await supabase
        .rpc('excluir_documento_nao_processado', { p_tipo: 'nfe', p_id: nfeId });
      if (rpcErr) {
        return new Response(
          JSON.stringify({ error: 'Erro ao excluir NF-e', code: 'INTERNAL_ERROR', details: rpcErr.message }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      await supabase.rpc('registrar_log', {
        p_empresa_id: empresa_id,
        p_nfce_id: nfeId,
        p_token_api_id: token_id,
        p_tipo: 'info',
        p_categoria: 'api',
        p_mensagem: `NF-e ${nfeRow.numero} excluída (status=${nfeRow.status}). Número liberado para reuso.`,
        p_detalhes: rpcRes,
        p_ip_origem: req.headers.get('x-forwarded-for'),
      });
      return new Response(
        JSON.stringify({ success: true, data: rpcRes }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // PUT /nfe-api/:id — corrige NF-e rejeitada/erro reusando mesmo id/numero/serie.
    // Aceita novo payload; reconstrói itens e re-transmite (PHP gera novo cNF/chave).
    if (method === 'PUT' && pathParts.length === 2 && pathParts[0] === 'nfe-api') {
      if (!permissoes.includes('emitir') && !permissoes.includes('emitir_nfe') && !permissoes.includes('reprocessar')) {
        return new Response(
          JSON.stringify({ error: 'Permission denied', code: 'PERMISSION_DENIED' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const nfeId = pathParts[1];
      const { data: nfeRow } = await supabase
        .from('nfe')
        .select('id, numero, serie, status')
        .eq('id', nfeId).eq('empresa_id', empresa_id).maybeSingle();
      if (!nfeRow) {
        return new Response(
          JSON.stringify({ error: 'NF-e not found', code: 'NOT_FOUND' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      if (!['rejeitada', 'erro', 'pendente'].includes(nfeRow.status)) {
        return new Response(
          JSON.stringify({ error: `NF-e status=${nfeRow.status} não pode ser corrigida via PUT`, code: 'INVALID_STATUS' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      let putPayload: NFePayload;
      try {
        putPayload = await req.json();
      } catch {
        return new Response(
          JSON.stringify({ error: 'Body JSON inválido', code: 'VALIDATION_ERROR' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      putPayload.itens = (putPayload.itens || []).map((item: any) => normalizeReformaPayloadItem({
        ...item,
        codigo: String(item.codigo ?? item.cProd ?? item.codigo_produto ?? '').trim(),
        descricao: String(item.descricao ?? item.xProd ?? item.descricao_produto ?? '').trim(),
        unidade: String(item.unidade ?? item.uCom ?? 'UN').trim(),
        quantidade: Number(item.quantidade ?? item.qCom ?? 0),
        valor_unitario: Number(item.valor_unitario ?? item.vUnCom ?? 0),
      })) as NFePayload['itens'];

      if (!putPayload.itens || putPayload.itens.length === 0) {
        return new Response(
          JSON.stringify({ error: 'Items are required', code: 'VALIDATION_ERROR' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Preserva número/série originais
      putPayload.serie = nfeRow.serie;
      (putPayload as any).numero = parseInt(String(nfeRow.numero).replace(/\D/g, ''), 10);

      // Totais
      let valorProdutos = 0, valorIcms = 0, valorIpi = 0, valorPis = 0, valorCofins = 0;
      for (const item of putPayload.itens) {
        const v = (item.quantidade || 0) * (item.valor_unitario || 0);
        valorProdutos += v;
        valorIcms += valorIcmsItem(item, v);
        valorIpi += v * (item.aliquota_ipi || 0) / 100;
        valorPis += v * (item.aliquota_pis || 0) / 100;
        valorCofins += v * (item.aliquota_cofins || 0) / 100;
      }
      const valorTotal = valorProdutos - (putPayload.valor_desconto || 0)
        + (putPayload.valor_frete || 0) + (putPayload.valor_seguro || 0)
        + (putPayload.valor_outras_despesas || 0) + valorIpi;

      normalizarDestinatarioNfe(putPayload);
      const dest = putPayload.destinatario || {} as any;

      await supabase.from('nfe').update({
        status: 'pendente',
        tentativas: 0,
        erro_processamento: null,
        payload_entrada: putPayload,
        valor_total: valorTotal,
        valor_produtos: valorProdutos,
        valor_desconto: putPayload.valor_desconto || 0,
        valor_frete: putPayload.valor_frete || 0,
        valor_seguro: putPayload.valor_seguro || 0,
        valor_outras_despesas: putPayload.valor_outras_despesas || 0,
        valor_icms: valorIcms,
        valor_ipi: valorIpi,
        valor_pis: valorPis,
        valor_cofins: valorCofins,
        natureza_operacao: putPayload.natureza_operacao || 'VENDA',
        finalidade: putPayload.finalidade || '1',
        modalidade_frete: String(putPayload.modalidade_frete ?? '9'),
        dest_cpf_cnpj: dest.cpf_cnpj?.replace(/\D/g, '') || null,
        dest_nome: dest.nome || null,
        dest_ie: dest.ie?.replace(/\D/g, '') || null,
        dest_email: dest.email || null,
        dest_logradouro: dest.logradouro || null,
        dest_numero: dest.numero || null,
        dest_complemento: dest.complemento || null,
        dest_bairro: dest.bairro || null,
        dest_municipio: dest.municipio || null,
        dest_codigo_municipio: dest.codigo_municipio || null,
        dest_uf: dest.uf || null,
        dest_cep: dest.cep || null,
        dest_telefone: dest.telefone || null,
        xml_envio: null,
        xml_retorno: null,
      }).eq('id', nfeId);

      // Substitui itens
      await supabase.from('nfe_itens').delete().eq('nfe_id', nfeId);
      const itensToInsert = putPayload.itens.map((item, index) => {
        const v = (item.quantidade || 0) * (item.valor_unitario || 0);
        const baseIcms = baseIcmsItem(item, v);
        const valorIcmsDoItem = valorIcmsItem(item, v);
        const vbcIbsCbs = item.vbc_ibs_cbs ?? v;
        const aliqIbsUf = item.p_aliq_efet_ibs_uf || item.aliquota_ibs_uf || 0;
        const aliqIbsMun = item.p_aliq_efet_ibs_mun || item.aliquota_ibs_mun || 0;
        const aliqCbs = item.p_aliq_efet_cbs || item.aliquota_cbs || 0;
        return {
          nfe_id: nfeId,
          numero_item: index + 1,
          codigo_produto: item.codigo,
          ...(() => { const g = resolverGtin([item as any]); return { cean: g.cean, cean_trib: g.cean_trib }; })(),
          descricao: item.descricao,
          ncm: item.ncm, cfop: item.cfop, unidade: item.unidade,
          quantidade: item.quantidade, valor_unitario: item.valor_unitario, valor_total: v,
          cst_icms: item.cst_icms, csosn: item.csosn,
          aliquota_icms: item.aliquota_icms || 0,
          base_calculo_icms: baseIcms,
          valor_icms: valorIcmsDoItem,
          cst_ipi: item.cst_ipi, aliquota_ipi: item.aliquota_ipi || 0,
          base_calculo_ipi: item.base_calculo_ipi || v,
          valor_ipi: (item.base_calculo_ipi || v) * (item.aliquota_ipi || 0) / 100,
          cst_pis: item.cst_pis, aliquota_pis: item.aliquota_pis || 0,
          base_calculo_pis: item.base_calculo_pis || v,
          valor_pis: (item.base_calculo_pis || v) * (item.aliquota_pis || 0) / 100,
          cst_cofins: item.cst_cofins, aliquota_cofins: item.aliquota_cofins || 0,
          base_calculo_cofins: item.base_calculo_cofins || v,
          valor_cofins: (item.base_calculo_cofins || v) * (item.aliquota_cofins || 0) / 100,
          cst_ibs_cbs: item.cst_ibs_cbs || null,
          c_class_trib: item.c_class_trib || null,
          vbc_ibs_cbs: vbcIbsCbs,
          aliquota_ibs_uf: item.aliquota_ibs_uf || 0,
          valor_ibs_uf: vbcIbsCbs * aliqIbsUf / 100,
          p_aliq_efet_ibs_uf: aliqIbsUf,
          aliquota_ibs_mun: item.aliquota_ibs_mun || 0,
          valor_ibs_mun: vbcIbsCbs * aliqIbsMun / 100,
          p_aliq_efet_ibs_mun: aliqIbsMun,
          aliquota_cbs: item.aliquota_cbs || 0,
          valor_cbs: vbcIbsCbs * aliqCbs / 100,
          p_aliq_efet_cbs: aliqCbs,
        };
      });
      await supabase.from('nfe_itens').insert(itensToInsert);

      await supabase.from('fila_processamento_nfe').upsert(
        { nfe_id: nfeId, tentativas: 0, proximo_processamento: new Date().toISOString(), erro_ultimo: null },
        { onConflict: 'nfe_id' },
      );

      let emitResult: any = null;
      try {
        const { data: fr, error: fe } = await supabase.functions.invoke('fiscal-api', {
          body: { action: 'emit_nfe', nfe_id: nfeId },
        });
        if (!fe && fr?.success) {
          emitResult = fr.data;
          if (!['processando', 'pendente'].includes(String(fr.data?.status || ''))) {
            await supabase.from('fila_processamento_nfe').delete().eq('nfe_id', nfeId);
          }
        } else {
          console.warn('[nfe-api][PUT] emit failed:', fe?.message || fr?.error);
        }
      } catch (e: any) {
        console.warn('[nfe-api][PUT] emit exception:', e?.message);
      }

      await supabase.rpc('registrar_log', {
        p_empresa_id: empresa_id,
        p_nfce_id: nfeId,
        p_token_api_id: token_id,
        p_tipo: 'info',
        p_categoria: 'api',
        p_mensagem: `PUT NF-e ${nfeRow.numero} (correção reusando número)`,
        p_ip_origem: req.headers.get('x-forwarded-for'),
      });

      return new Response(
        JSON.stringify({ success: true, data: emitResult || { id: nfeId, numero: nfeRow.numero, serie: nfeRow.serie, status: 'pendente' } }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }


    return new Response(
      JSON.stringify({ error: 'Endpoint not found', code: 'NOT_FOUND' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );

  } catch (error) {
    console.error('Unhandled error:', error);
    return new Response(
      JSON.stringify({ error: 'Internal server error', code: 'INTERNAL_ERROR' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
