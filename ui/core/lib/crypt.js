/* PDF の標準の暗号化(パスワード保護)。
   - 保護をかける: AES-256(PDF 2.0 の R6)で、文字列とストリームをすべて暗号化する
   - パスワードを確かめる: R2〜R6 の「開くパスワード」「権限パスワード」のどちらに当たるかを調べる
   - 暗号を外す: RC4・AES-128・AES-256 の文字列とストリームを、正しいパスワードで元に戻す(decryptPdf) */
import {
  PDFDocument, PDFName, PDFNumber, PDFHexString, PDFString, PDFArray, PDFDict, PDFRawStream, PDFBool,
  PDFParser, PDFObjectStreamParser, PDFWriter, PDFRef,
} from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

const enc = new TextEncoder();
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// ---------- 暗号の部品 ----------
async function sha(name, data) {
  return new Uint8Array(await crypto.subtle.digest(name, data));
}
async function aesCbc(keyBytes, iv, data, { pad = true, decrypt = false } = {}) {
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-CBC', false, [decrypt ? 'decrypt' : 'encrypt']);
  if (decrypt) return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, data));
  const out = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, data));
  // 詰め物なし: 長さが16の倍数のとき、最後の詰め物ぶんの1ブロックを落とせば同じになる
  return pad ? out : out.subarray(0, data.length);
}
// 詰め物なしの AES-CBC 復号(OE/UE 用)。後ろに詰め物の1ブロックを足して WebCrypto に渡す
async function aesCbcDecryptNoPad(keyBytes, iv, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-CBC', false, ['encrypt', 'decrypt']);
  const last = data.subarray(data.length - 16);
  const padBlock = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: last }, key, new Uint8Array(0)));
  const out = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, cat(data, padBlock.subarray(0, 16))));
  return out.subarray(0, data.length);
}

function rc4(key, data) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) s[i] = i;
  for (let i = 0, j = 0; i < 256; i += 1) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = new Uint8Array(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k += 1) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

// MD5(古い R2〜R4 のパスワード確認にだけ使う。WebCrypto に無いので自前)
function md5(data) {
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i += 1) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32);
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const len = data.length;
  const blocks = ((len + 8) >> 6) + 1;
  const buf = new Uint8Array(blocks * 64);
  buf.set(data);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(buf.length - 8, (len * 8) >>> 0, true);
  view.setUint32(buf.length - 4, Math.floor((len * 8) / 2 ** 32), true);
  let a0 = 0x67452301; let b0 = 0xefcdab89; let c0 = 0x98badcfe; let d0 = 0x10325476;
  for (let off = 0; off < buf.length; off += 64) {
    let a = a0; let b = b0; let c = c0; let d = d0;
    for (let i = 0; i < 64; i += 1) {
      let f; let g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; } else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; } else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; } else { f = c ^ (b | ~d); g = (7 * i) % 16; }
      const tmp = d;
      d = c;
      c = b;
      const x = (a + f + K[i] + view.getUint32(off + g * 4, true)) >>> 0;
      const sh = S[(i >> 4) * 4 + (i % 4)];
      b = (b + ((x << sh) | (x >>> (32 - sh)))) >>> 0;
      a = tmp;
    }
    a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
  }
  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  [a0, b0, c0, d0].forEach((v, i) => ov.setUint32(i * 4, v, true));
  return out;
}

// ---------- パスワードの扱い ----------
const PAD = new Uint8Array([0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a]);

// R6 は UTF-8(SASLprep の代わりに NFKC で正規化)、127バイトまで
const pw6 = (pw) => enc.encode(pw.normalize('NFKC')).subarray(0, 127);
// R2〜R4 は PDFDocEncoding(ここでは Latin-1 の範囲だけ)。32バイトに足りない分は決まった並びで埋める
function pw4(pw) {
  const bytes = Uint8Array.from([...pw].map((ch) => ch.charCodeAt(0) & 255)).subarray(0, 32);
  return cat(bytes, PAD.subarray(0, 32 - bytes.length));
}

// ISO 32000-2 のハッシュ(アルゴリズム 2.B)
async function hash2B(password, salt, udata) {
  let k = await sha('SHA-256', cat(password, salt, udata));
  for (let i = 0; ; i += 1) {
    const one = cat(password, k, udata);
    const k1 = new Uint8Array(one.length * 64);
    for (let j = 0; j < 64; j += 1) k1.set(one, j * one.length);
    const e = await aesCbc(k.subarray(0, 16), k.subarray(16, 32), k1, { pad: false });
    let sum = 0;
    for (let j = 0; j < 16; j += 1) sum += e[j];
    const algo = ['SHA-256', 'SHA-384', 'SHA-512'][sum % 3];
    k = await sha(algo, e);
    if (i >= 63 && e[e.length - 1] <= i - 31) break;
  }
  return k.subarray(0, 32);
}

// ---------- 暗号化 ----------
// 許可の印(P)。bit 3 印刷・4 変更・5 コピー・6 注釈・9 フォーム入力・10 読み上げ用の抽出・11 ページの組み替え・12 高画質の印刷
export function permissionBits({ print = true, highPrint = true, modify = true, copy = true, annotate = true, fill = true, assemble = true }) {
  let p = 0xfffff0c0;
  if (print) p |= 1 << 2;
  if (modify) p |= 1 << 3;
  if (copy) p |= 1 << 4;
  if (annotate) p |= 1 << 5;
  if (fill || annotate) p |= 1 << 8;
  p |= 1 << 9;
  if (assemble || modify) p |= 1 << 10;
  if (highPrint && print) p |= 1 << 11;
  return p | 0;
}

// 開いた PDF(暗号なし)に AES-256 の保護をかけて、新しいバイト列を返す
export async function encryptPdf(bytes, { userPassword = '', ownerPassword = '', permissions = {} } = {}) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const ctx = doc.context;
  const owner = ownerPassword || userPassword || crypto.randomUUID();
  const fileKey = rand(32);
  const P = permissionBits(permissions);

  const up = pw6(userPassword);
  const op = pw6(owner);
  const uVal = rand(8); const uKey = rand(8);
  const U = cat(await hash2B(up, uVal, new Uint8Array(0)), uVal, uKey);
  const UE = await aesCbc(await hash2B(up, uKey, new Uint8Array(0)), new Uint8Array(16), fileKey, { pad: false });
  const oVal = rand(8); const oKey = rand(8);
  const O = cat(await hash2B(op, oVal, U), oVal, oKey);
  const OE = await aesCbc(await hash2B(op, oKey, U), new Uint8Array(16), fileKey, { pad: false });
  const perms = new Uint8Array(16);
  new DataView(perms.buffer).setInt32(0, P, true);
  perms.set([0xff, 0xff, 0xff, 0xff, 0x54, 0x61, 0x64, 0x62], 4);
  perms.set(rand(4), 12);
  const Perms = await aesCbc(fileKey, new Uint8Array(16), perms, { pad: false });

  // 文字列とストリームを、1つずつ AES-256 で暗号化する(先頭に乱数の IV を付ける)
  const encryptBytes = async (data) => {
    const iv = rand(16);
    return cat(iv, await aesCbc(fileKey, iv, data));
  };
  const walk = async (obj) => {
    if (obj instanceof PDFString || obj instanceof PDFHexString) {
      return PDFHexString.of(toHex(await encryptBytes(obj.asBytes())));
    }
    if (obj instanceof PDFArray) {
      for (let i = 0; i < obj.size(); i += 1) obj.set(i, await walk(obj.get(i)));
      return obj;
    }
    if (obj instanceof PDFDict) {
      for (const [k, v] of obj.entries()) obj.set(k, await walk(v));
      return obj;
    }
    return obj;
  };
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFRawStream) {
      await walk(obj.dict);
      const contents = await encryptBytes(obj.getContents());
      ctx.assign(ref, PDFRawStream.of(obj.dict, contents));
    } else if (obj instanceof PDFDict || obj instanceof PDFArray) {
      await walk(obj);
    } else if (obj instanceof PDFString || obj instanceof PDFHexString) {
      ctx.assign(ref, await walk(obj));
    } else if (typeof obj?.getContents === 'function' && obj.dict) {
      // pdf-lib が作ったばかりのストリーム(内容をあとで組み立てる型)も、いまのバイト列で暗号化する
      await walk(obj.dict);
      const contents = await encryptBytes(obj.getContents());
      ctx.assign(ref, PDFRawStream.of(obj.dict, contents));
    }
  }

  const hex = (b) => PDFHexString.of(toHex(b));
  const encryptDict = ctx.obj({
    Filter: 'Standard', V: 5, R: 6, Length: 256,
    CF: { StdCF: { AuthEvent: 'DocOpen', CFM: 'AESV3', Length: 32 } },
    StmF: 'StdCF', StrF: 'StdCF',
    O: hex(O), U: hex(U), OE: hex(OE), UE: hex(UE), P: PDFNumber.of(P), Perms: hex(Perms),
  });
  encryptDict.set(PDFName.of('EncryptMetadata'), PDFBool.True);
  ctx.trailerInfo.Encrypt = ctx.register(encryptDict);
  const id = hex(rand(16));
  ctx.trailerInfo.ID = ctx.obj([id, id]);
  // 暗号化した中身を描き直されないよう、オブジェクトストリームは使わない
  return doc.save({ useObjectStreams: false, updateFieldAppearances: false, addDefaultPage: false });
}

const toHex = (b) => Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');

// ---------- 暗号の情報を読む(pdf-lib は暗号化された PDF を開けないので、末尾の辞書だけを自前で読む) ----------
const latin1 = new TextDecoder('latin1');

export function readEncryption(bytes) {
  const text = latin1.decode(bytes);
  const refs = [...text.matchAll(/\/Encrypt\s*(\d+)\s+(\d+)\s+R/g)];
  let dict = null;
  if (refs.length) {
    const [, num, gen] = refs[refs.length - 1];
    const objs = [...text.matchAll(new RegExp(`(?:^|[^0-9])${num}\\s+${gen}\\s+obj`, 'g'))];
    if (!objs.length) return null;
    const at = objs[objs.length - 1].index + objs[objs.length - 1][0].length;
    dict = new MiniParser(text, at).value();
  } else {
    const direct = [...text.matchAll(/\/Encrypt\s*<</g)];
    if (!direct.length) return null;
    dict = new MiniParser(text, direct[direct.length - 1].index + 8).value();
  }
  const idHits = [...text.matchAll(/\/ID\s*\[/g)];
  const ids = idHits.length ? new MiniParser(text, idHits[idHits.length - 1].index + 3).value() : null;
  if (!dict || typeof dict !== 'object') return null;
  return {
    filter: dict.Filter, v: dict.V ?? 0, r: dict.R ?? 2, length: dict.Length ?? 40,
    o: dict.O, u: dict.U, oe: dict.OE, ue: dict.UE, p: dict.P ?? -1, encryptMetadata: dict.EncryptMetadata !== false,
    cf: dict.CF && typeof dict.CF === 'object' ? dict.CF : {}, stmF: dict.StmF || 'Identity', strF: dict.StrF || 'Identity',
    ref: refs.length ? { num: Number(refs[refs.length - 1][1]), gen: Number(refs[refs.length - 1][2]) } : null,
    id0: Array.isArray(ids) && ids[0] instanceof Uint8Array ? ids[0] : new Uint8Array(0),
  };
}

// PDF の値を読むだけの小さな字句解析(辞書・配列・文字列・数・名前・真偽)
class MiniParser {
  constructor(text, at) { this.s = text; this.i = at; }
  ws() {
    for (;;) {
      while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i += 1;
      if (this.s[this.i] === '%') { while (this.i < this.s.length && !/[\r\n]/.test(this.s[this.i])) this.i += 1; } else break;
    }
  }
  value() {
    this.ws();
    const s = this.s;
    const c = s[this.i];
    if (c === '<' && s[this.i + 1] === '<') {
      this.i += 2;
      const out = {};
      for (;;) {
        this.ws();
        if (s[this.i] === '>' && s[this.i + 1] === '>') { this.i += 2; return out; }
        if (s[this.i] !== '/') return out;
        const key = this.name();
        out[key] = this.value();
      }
    }
    if (c === '[') {
      this.i += 1;
      const out = [];
      for (;;) {
        this.ws();
        if (s[this.i] === ']') { this.i += 1; return out; }
        if (this.i >= s.length) return out;
        out.push(this.value());
      }
    }
    if (c === '<') {
      const end = s.indexOf('>', this.i);
      const hexText = s.slice(this.i + 1, end).replace(/\s/g, '');
      this.i = end + 1;
      const padded = hexText.length % 2 ? `${hexText}0` : hexText;
      return Uint8Array.from(padded.match(/../g) || [], (h) => parseInt(h, 16));
    }
    if (c === '(') return this.literal();
    if (c === '/') return this.name();
    const m = /^(true|false|null|[+-]?(?:\d+\.?\d*|\.\d+))(?:\s+(\d+)\s+R)?/.exec(s.slice(this.i, this.i + 40));
    if (!m) { this.i += 1; return null; }
    this.i += m[0].length;
    if (m[1] === 'true') return true;
    if (m[1] === 'false') return false;
    if (m[1] === 'null') return null;
    return m[2] ? { ref: Number(m[1]) } : Number(m[1]);
  }
  name() {
    this.i += 1;
    const m = /^[^\s/<>[\]()%{}]*/.exec(this.s.slice(this.i, this.i + 128));
    this.i += m[0].length;
    return m[0].replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }
  literal() {
    const s = this.s;
    const out = [];
    let depth = 0;
    this.i += 1;
    while (this.i < s.length) {
      const ch = s[this.i];
      this.i += 1;
      if (ch === '\\') {
        const n = s[this.i];
        this.i += 1;
        const map = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
        if (n in map) out.push(map[n]);
        else if (/[0-7]/.test(n)) {
          let oct = n;
          while (oct.length < 3 && /[0-7]/.test(s[this.i])) { oct += s[this.i]; this.i += 1; }
          out.push(parseInt(oct, 8) & 255);
        } else if (n === '\r') { if (s[this.i] === '\n') this.i += 1; } else if (n !== '\n') out.push(n.charCodeAt(0) & 255);
      } else if (ch === '(') { depth += 1; out.push(40); } else if (ch === ')') {
        if (depth === 0) break;
        depth -= 1;
        out.push(41);
      } else out.push(ch.charCodeAt(0) & 255);
    }
    return Uint8Array.from(out);
  }
}

// ---------- パスワードを確かめる ----------
// 'owner'(権限パスワード)・'user'(開くパスワード)・null(どちらでもない)を返す
export async function checkPassword(info, password) {
  if (!info || info.filter !== 'Standard') return null;
  const { r, o, u } = info;
  if (!(o instanceof Uint8Array) || !(u instanceof Uint8Array)) return null;
  if (r >= 5) {
    const pw = pw6(password);
    const h = r === 5 ? (pwd, salt, ud) => sha('SHA-256', cat(pwd, salt, ud)).then((x) => x.subarray(0, 32)) : hash2B;
    if (same(await h(pw, o.subarray(32, 40), u.subarray(0, 48)), o.subarray(0, 32))) return 'owner';
    if (same(await h(pw, u.subarray(32, 40), new Uint8Array(0)), u.subarray(0, 32))) return 'user';
    return null;
  }
  // R2〜R4: 権限パスワードから開くパスワードを取り出して確かめる
  const n = r === 2 ? 5 : Math.max(5, Math.min(16, Math.floor((info.length || 40) / 8)));
  let ok = md5(pw4(password));
  if (r >= 3) for (let i = 0; i < 50; i += 1) ok = md5(ok.subarray(0, n));
  const okey = ok.subarray(0, n);
  let userPad = o.subarray(0, 32);
  if (r === 2) userPad = rc4(okey, userPad);
  else for (let i = 19; i >= 0; i -= 1) userPad = rc4(okey.map((b) => b ^ i), userPad);
  if (await checkUser4(info, userPad, n)) return 'owner';
  if (await checkUser4(info, pw4(password), n)) return 'user';
  return null;
}

// R2〜R4 の文書の鍵(アルゴリズム 2)
function fileKey4(info, paddedPw, n) {
  const { r, o, p, id0, encryptMetadata } = info;
  const pBytes = new Uint8Array(4);
  new DataView(pBytes.buffer).setInt32(0, p, true);
  let k = md5(cat(paddedPw, o.subarray(0, 32), pBytes, id0, r >= 4 && !encryptMetadata ? new Uint8Array([255, 255, 255, 255]) : new Uint8Array(0)));
  if (r >= 3) for (let i = 0; i < 50; i += 1) k = md5(k.subarray(0, n));
  return k.slice(0, n);
}

async function checkUser4(info, paddedPw, n) {
  const { r, u, id0 } = info;
  const key = fileKey4(info, paddedPw, n);
  if (r === 2) return same(rc4(key, PAD), u.subarray(0, 32));
  let x = rc4(key, md5(cat(PAD, id0)));
  for (let i = 1; i <= 19; i += 1) x = rc4(key.map((b) => b ^ i), x);
  return same(x.subarray(0, 16), u.subarray(0, 16));
}

// 許可の印から、編集が止められているかどうか
export function isRestricted(info) {
  if (!info) return false;
  const p = info.p | 0;
  const has = (bit) => (p & (1 << (bit - 1))) !== 0;
  return !has(4) || !has(11) || !has(6) || !has(5) || !has(3);
}

// ---------- 暗号を外す ----------
// 正しいパスワードから、文書の鍵を作る(パスワードが違えば null)
async function fileKey(info, password) {
  const role = await checkPassword(info, password);
  if (!role) return null;
  const { r, o, u } = info;
  if (r >= 5) {
    const pw = pw6(password);
    const h = r === 5 ? (pwd, salt, ud) => sha('SHA-256', cat(pwd, salt, ud)).then((x) => x.subarray(0, 32)) : hash2B;
    const zero = new Uint8Array(16);
    if (role === 'owner') return aesCbcDecryptNoPad(await h(pw, o.subarray(40, 48), u.subarray(0, 48)), zero, info.oe);
    return aesCbcDecryptNoPad(await h(pw, u.subarray(40, 48), new Uint8Array(0)), zero, info.ue);
  }
  const n = r === 2 ? 5 : Math.max(5, Math.min(16, Math.floor((info.length || 40) / 8)));
  let padded = pw4(password);
  if (role === 'owner') {
    // 権限パスワードから、開くパスワード(詰め物つき)を取り出す
    let ok = md5(pw4(password));
    if (r >= 3) for (let i = 0; i < 50; i += 1) ok = md5(ok.subarray(0, n));
    const okey = ok.subarray(0, n);
    padded = o.subarray(0, 32);
    if (r === 2) padded = rc4(okey, padded);
    else for (let i = 19; i >= 0; i -= 1) padded = rc4(okey.map((b) => b ^ i), padded);
  }
  return fileKey4(info, padded, n);
}

// 文字列・ストリームそれぞれの暗号の種類('rc4' | 'aes128' | 'aes256' | 'none')
function cipherOf(info, filterName) {
  if (info.v < 4) return 'rc4';
  if (filterName === 'Identity') return 'none';
  const cfm = info.cf?.[filterName]?.CFM;
  if (cfm === 'AESV3') return 'aes256';
  if (cfm === 'AESV2') return 'aes128';
  if (cfm === 'V2') return 'rc4';
  if (cfm === 'None') return 'none';
  return info.v >= 5 ? 'aes256' : 'rc4';
}

function makeDecrypter(info, key) {
  const keys = new Map();
  const cryptoKey = (k) => {
    const id = toHex(k);
    if (!keys.has(id)) keys.set(id, crypto.subtle.importKey('raw', k, 'AES-CBC', false, ['encrypt', 'decrypt']));
    return keys.get(id);
  };
  // 1つずつのオブジェクトの鍵(アルゴリズム 1)。AES-256 は文書の鍵をそのまま使う
  const objectKey = (num, gen, kind) => {
    if (kind === 'aes256') return key;
    const extra = kind === 'aes128' ? [0x73, 0x41, 0x6c, 0x54] : [];
    const k = md5(cat(key, new Uint8Array([num & 255, (num >> 8) & 255, (num >> 16) & 255, gen & 255, (gen >> 8) & 255, ...extra])));
    return k.subarray(0, Math.min(key.length + 5, 16));
  };
  return async (data, num, gen, kind) => {
    if (kind === 'none' || !data.length) return data;
    const k = objectKey(num, gen, kind);
    if (kind === 'rc4') return rc4(k, data);
    if (data.length < 32 || data.length % 16) {
      // 形の崩れた AES の値。16の倍数に満たない部分は捨てて、詰め物なしで戻す
      const body = data.subarray(16, 16 + Math.floor((data.length - 16) / 16) * 16);
      if (!body.length) return new Uint8Array(0);
      return aesCbcDecryptNoPad(k, data.subarray(0, 16), body);
    }
    try {
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: data.subarray(0, 16) }, await cryptoKey(k), data.subarray(16)));
    } catch {
      return aesCbcDecryptNoPad(k, data.subarray(0, 16), data.subarray(16));
    }
  };
}

/**
 * パスワードで暗号を外し、暗号のない PDF のバイト列を返す。パスワードが違えば null。
 * pdf-lib は暗号化されたオブジェクトストリームを読めないので、読み込みの途中でいったん脇に置き、
 * 復号してから中身を取り出す。
 */
export async function decryptPdf(bytes, password) {
  const info = readEncryption(bytes);
  if (!info) return bytes;
  if (info.filter !== 'Standard') throw new Error('このパスワード方式(証明書など)には対応していません');
  const key = await fileKey(info, password);
  if (!key) return null;
  const dec = makeDecrypter(info, key);
  const stmKind = cipherOf(info, info.stmF);
  const strKind = cipherOf(info, info.strF);

  // 1. 読み込む。オブジェクトストリームは脇に置く
  const held = [];
  let lastRef = null;
  const origHeader = PDFParser.prototype.parseIndirectObjectHeader;
  const origFor = PDFObjectStreamParser.forStream;
  PDFParser.prototype.parseIndirectObjectHeader = function header(...a) {
    lastRef = origHeader.apply(this, a);
    return lastRef;
  };
  PDFObjectStreamParser.forStream = (stream) => {
    held.push({ stream, ref: lastRef });
    return { parseIntoContext: async () => {} };
  };
  let context;
  try {
    context = await PDFParser.forBytesWithOptions(bytes, Infinity, false, false).parseDocument();
  } finally {
    PDFParser.prototype.parseIndirectObjectHeader = origHeader;
    PDFObjectStreamParser.forStream = origFor;
  }

  // 2. オブジェクトストリームを復号して、中身を取り出す(上にある普通のオブジェクトのほうを優先)
  const topLevel = new Map(context.enumerateIndirectObjects().map(([r, o]) => [r.tag, [r, o]]));
  const inStream = new Set();
  for (const { stream, ref } of held) {
    const plain = await dec(stream.contents, ref.objectNumber, ref.generationNumber, stmKind);
    const before = new Set(context.enumerateIndirectObjects().map(([r]) => r.tag));
    await origFor(PDFRawStream.of(stream.dict, plain), () => false).parseIntoContext();
    for (const [r] of context.enumerateIndirectObjects()) {
      if (topLevel.has(r.tag)) context.assign(...topLevel.get(r.tag));
      else if (!before.has(r.tag) || inStream.has(r.tag)) inStream.add(r.tag);
    }
  }

  // 3. 文字列とストリームを復号する(オブジェクトストリームの中の文字列は、ストリームごと復号済み)
  const encRef = context.trailerInfo.Encrypt;
  const walk = async (v, num, gen) => {
    if (v instanceof PDFString || v instanceof PDFHexString) {
      return PDFHexString.of(toHex(await dec(v.asBytes(), num, gen, strKind)));
    }
    if (v instanceof PDFArray) {
      for (let i = 0; i < v.size(); i += 1) v.set(i, await walk(v.get(i), num, gen));
      return v;
    }
    if (v instanceof PDFDict) {
      const isSig = v.get(PDFName.of('Type')) === PDFName.of('Sig');
      for (const [k, val] of v.entries()) {
        if (isSig && k === PDFName.of('Contents')) continue; // 署名の中身は暗号化されない決まり
        v.set(k, await walk(val, num, gen));
      }
      return v;
    }
    return v;
  };
  for (const [ref, obj] of context.enumerateIndirectObjects()) {
    if (ref === encRef) continue;
    const { objectNumber: num, generationNumber: gen } = ref;
    const strings = !inStream.has(ref.tag);
    if (obj instanceof PDFRawStream) {
      const type = obj.dict.get(PDFName.of('Type'));
      if (strings) await walk(obj.dict, num, gen);
      if (type === PDFName.of('XRef')) continue;
      if (type === PDFName.of('Metadata') && !info.encryptMetadata) continue;
      context.assign(ref, PDFRawStream.of(obj.dict, await dec(obj.contents, num, gen, stmKind)));
    } else if (strings) {
      const out = await walk(obj, num, gen);
      if (out !== obj) context.assign(ref, out);
    }
  }

  // 4. 暗号の印を外して書き出す
  if (encRef instanceof PDFRef) context.delete(encRef);
  context.trailerInfo.Encrypt = undefined;
  return PDFWriter.forContext(context, Infinity).serializeToBuffer();
}

export const _test = { md5, rc4, hash2B, aesCbcDecryptNoPad, decryptPdf };
