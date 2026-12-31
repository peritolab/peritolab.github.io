/* PeritoLab — las herramientas de las guías: comprobar la ubicación, huella SHA-256, fotos a PDF y reducir el peso.
   Todo se hace en este navegador: las fotos se leen del disco y no se envían a ningún sitio. Sin librerías.
   El HTML de cada una sale de scripts/web_herramientas.py; las pruebas, en tests/test_web_herramientas.py. */
(function () {
  "use strict";

  // ==================== Lo que hace el trabajo (sin tocar la página) ====================

  const letras = new TextDecoder("latin1");              // un carácter por byte: posición en el texto = posición en el archivo
  const trozo = (b, ini, largo) => letras.decode(b.subarray(ini, ini + largo));
  const vista = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);

  const esJpeg = (b) => b.length > 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF;
  const esHeic = (b) => b.length > 12 && trozo(b, 4, 4) === "ftyp" && /heic|heix|hevc|hevx|heim|heis|mif1|msf1|avif/.test(trozo(b, 8, 24));

  /** Las partes de un JPG antes de la imagen: [{marca, ini, datos, fin}] y dónde empieza la imagen. */
  function partesJpeg(b) {
    const partes = [];
    let p = 2;
    while (p + 4 <= b.length && b[p] === 0xFF) {
      const marca = b[p + 1];
      if (marca === 0xFF) { p++; continue; }                                       // relleno
      if (marca === 0xDA || marca === 0xD9) break;                                 // aquí empieza (o acaba) la imagen
      if (marca === 0x01 || (marca >= 0xD0 && marca <= 0xD7)) { p += 2; continue; } // marcas sin contenido
      const largo = b[p + 2] << 8 | b[p + 3];
      if (largo < 2 || p + 2 + largo > b.length) break;
      partes.push({ marca, ini: p, datos: p + 4, fin: p + 2 + largo });
      p += 2 + largo;
    }
    return { partes, imagen: p };
  }

  /** Dónde están el EXIF y el XMP de un HEIC (cajas ISO: meta → iinf dice qué es cada cosa e iloc dónde está). */
  function partesHeic(b) {
    const v = vista(b);
    const cajas = (ini, fin) => {
      const lista = [];
      let p = ini;
      while (p + 8 <= fin) {
        let largo = v.getUint32(p), cabeza = 8;
        if (largo === 1) { if (p + 16 > fin) break; largo = Number(v.getBigUint64(p + 8)); cabeza = 16; }
        else if (largo === 0) largo = fin - p;
        if (largo < cabeza || p + largo > fin) break;
        lista.push({ tipo: trozo(b, p + 4, 4), ini: p + cabeza, fin: p + largo });
        p += largo;
      }
      return lista;
    };
    const salida = { exif: [], xmp: [] };
    const meta = cajas(0, b.length).find((c) => c.tipo === "meta");
    if (!meta) return salida;
    const dentro = cajas(meta.ini + 4, meta.fin);
    const caja = (tipo) => dentro.find((c) => c.tipo === tipo);
    const iinf = caja("iinf"), iloc = caja("iloc"), idat = caja("idat");
    if (!iinf || !iloc) return salida;
    const tipos = {};
    cajas(iinf.ini + 4 + (b[iinf.ini] === 0 ? 2 : 4), iinf.fin).forEach((c) => {
      const version = b[c.ini];
      if (c.tipo !== "infe" || version < 2) return;
      const id = version === 2 ? v.getUint16(c.ini + 4) : v.getUint32(c.ini + 4);
      tipos[id] = trozo(b, c.ini + (version === 2 ? 8 : 10), 4);
    });
    const version = b[iloc.ini];
    let q = iloc.ini + 4;
    const numero = (bytes) => {
      const n = bytes === 0 ? 0 : bytes === 2 ? v.getUint16(q) : bytes === 4 ? v.getUint32(q) : Number(v.getBigUint64(q));
      q += bytes;
      return n;
    };
    const t1 = numero(2), oDonde = t1 >> 12, oLargo = t1 >> 8 & 15, oBase = t1 >> 4 & 15, oIndice = version ? t1 & 15 : 0;
    for (let cuantos = numero(version < 2 ? 2 : 4); cuantos > 0 && q < iloc.fin; cuantos--) {
      const id = numero(version < 2 ? 2 : 4);
      const metodo = version ? numero(2) & 15 : 0;
      q += 2;
      const base = numero(oBase);
      for (let n = numero(2); n > 0 && q < iloc.fin; n--) {
        numero(oIndice);
        const ini = base + numero(oDonde) + (metodo === 1 && idat ? idat.ini : 0), largo = numero(oLargo);
        if (metodo > 1 || ini + largo > b.length) continue;
        if (tipos[id] === "Exif" && largo > 12) salida.exif.push([ini + 4 + v.getUint32(ini), ini + largo]);
        if (tipos[id] === "mime") salida.xmp.push([ini, ini + largo]);
      }
    }
    return salida;
  }

  /** Dónde están los datos de la foto: {tipo, exif: [[ini, fin]…], xmp: [[ini, fin]…]}. */
  function partes(b) {
    if (esHeic(b)) return Object.assign({ tipo: "heic" }, partesHeic(b));
    const salida = { tipo: esJpeg(b) ? "jpg" : "otra", exif: [], xmp: [] };
    if (salida.tipo === "jpg") {
      partesJpeg(b).partes.forEach((p) => {
        if (p.marca !== 0xE1) return;
        if (trozo(b, p.datos, 6) === "Exif\0\0") salida.exif.push([p.datos + 6, p.fin]);
        else if (/^http:\/\/ns\.adobe\.com\/x/.test(trozo(b, p.datos, 24))) salida.xmp.push([p.datos, p.fin]);
      });
    }
    return salida;
  }

  // El EXIF es una carpeta (IFD) de fichas de 12 bytes, con otras carpetas dentro: la de la foto y la del GPS.
  const BYTES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];

  function abrirExif(b, base, fin) {
    if (base + 8 > fin) return null;
    const v = vista(b), le = b[base] === 0x49;
    if ((!le && b[base] !== 0x4D) || v.getUint16(base + 2, le) !== 42) return null;
    const u16 = (p) => v.getUint16(p, le), u32 = (p) => v.getUint32(p, le);
    const carpeta = (donde) => {
      const p = base + donde;
      if (donde < 8 || p + 2 > fin) return null;
      const n = u16(p), fichas = {};
      if (p + 2 + n * 12 > fin) return null;
      for (let i = 0; i < n; i++) {
        const e = p + 2 + i * 12, largo = (BYTES[u16(e + 2)] || 1) * u32(e + 4);
        const sitio = largo > 4 ? base + u32(e + 8) : e + 8;
        if (sitio + largo <= fin) fichas[u16(e)] = { e, tipo: u16(e + 2), cuantos: u32(e + 4), sitio, largo };
      }
      const s = p + 2 + n * 12;
      return { p, n, fichas, siguiente: s + 4 <= fin ? u32(s) : 0 };
    };
    return { v, le, u16, u32, carpeta, primera: carpeta(u32(base + 4)) };
  }

  /** Lo que guarda la foto: fecha («2026-10-14 09:14:05»), cámara, orientación y si dice dónde se hizo. */
  function leerFoto(b) {
    const donde = partes(b);
    const foto = { tipo: donde.tipo, fecha: "", marca: "", modelo: "", orientacion: 1, desfase: "", gps: null, ubicacion: false };
    donde.exif.forEach(([base, fin]) => {
      const x = abrirExif(b, base, fin);
      if (!x || !x.primera) return;
      const palabra = (f) => f && f.tipo === 2 ? trozo(b, f.sitio, f.largo).split("\0")[0].trim() : "";
      const uno = x.primera.fichas;
      foto.marca = foto.marca || palabra(uno[0x010F]);
      foto.modelo = foto.modelo || palabra(uno[0x0110]);
      if (uno[0x0112]) foto.orientacion = x.u16(uno[0x0112].sitio) || 1;
      const dos = uno[0x8769] ? (x.carpeta(x.u32(uno[0x8769].sitio)) || { fichas: {} }).fichas : {};
      const fecha = palabra(dos[0x9003]) || palabra(uno[0x0132]);
      const f = /^(\d{4}):(\d\d):(\d\d) (\d\d:\d\d:\d\d)/.exec(fecha);
      if (f && f[1] !== "0000") foto.fecha = foto.fecha || `${f[1]}-${f[2]}-${f[3]} ${f[4]}`;
      foto.desfase = foto.desfase || palabra(dos[0x9011]);
      const gps = uno[0x8825] ? x.carpeta(x.u32(uno[0x8825].sitio)) : null;
      if (!gps) return;
      const grados = (valor, lado, negativo) => {
        if (!valor || valor.tipo !== 5 || valor.cuantos < 1) return NaN;
        let suma = 0;
        for (let i = 0; i < Math.min(3, valor.cuantos); i++) {
          const abajo = x.u32(valor.sitio + i * 8 + 4);
          if (!abajo) { if (i === 0) return NaN; continue; }
          suma += x.u32(valor.sitio + i * 8) / abajo / Math.pow(60, i);
        }
        return palabra(lado).toUpperCase() === negativo ? -suma : suma;
      };
      const lat = grados(gps.fichas[2], gps.fichas[1], "S"), lon = grados(gps.fichas[4], gps.fichas[3], "W");
      // Algunos móviles dejan el apartado a cero cuando no saben dónde están: eso no es una ubicación.
      if (isFinite(lat) && isFinite(lon) && (lat !== 0 || lon !== 0)) foto.gps = { lat, lon };
    });
    foto.ubicacion = Boolean(foto.gps) || donde.xmp.some(([ini, fin]) => gpsEnTexto(b, ini, fin, false)) || gpsEnVideo(b, donde.tipo, false);
    return foto;
  }

  /** El XMP (texto) puede repetir las coordenadas. Con «borrar», las tapa con espacios: el archivo no cambia de tamaño. */
  function gpsEnTexto(b, ini, fin, borrar) {
    const busca = /exif:GPS\w+(?:\s*=\s*["']|>)([^"'<]*)/g, s = trozo(b, ini, fin - ini);
    let hay = false, m;
    while ((m = busca.exec(s))) {
      if (!m[1].trim()) continue;
      hay = true;
      const desde = ini + m.index + m[0].length - m[1].length;
      if (borrar) b.fill(0x20, desde, desde + m[1].length);
    }
    return hay;
  }

  /** Las fotos «en movimiento» llevan un vídeo pegado al final, que puede guardar el sitio («+28.1235-015.4362/»). */
  function gpsEnVideo(b, tipo, borrar) {
    if (tipo !== "jpg") return false;
    let hay = false;
    for (let p = b.indexOf(0xA9); p >= 0 && p + 10 < b.length; p = b.indexOf(0xA9, p + 1)) {
      if (b[p + 1] !== 0x78 || b[p + 2] !== 0x79 || b[p + 3] !== 0x7A) continue;      // «©xyz»
      const largo = Math.min(b[p + 4] << 8 | b[p + 5], 64), s = trozo(b, p + 8, largo);
      if (!/^[+-]\d{1,3}\.\d+[+-]\d{1,3}\.\d+/.test(s)) continue;
      hay = true;
      if (borrar) b.fill(0x20, p + 8, p + 8 + largo);
    }
    return hay;
  }

  /** Una copia de la foto sin la ubicación. No se vuelve a comprimir: solo cambian los datos del GPS. */
  function sinUbicacion(original) {
    const b = original.slice(), donde = partes(b);
    donde.exif.forEach(([base, fin]) => {
      const x = abrirExif(b, base, fin);
      if (!x) return;
      let sitio = x.u32(base + 4);
      for (let vuelta = 0; vuelta < 2 && sitio; vuelta++) {                            // la foto y su miniatura
        const c = x.carpeta(sitio);
        if (!c) break;
        const ficha = c.fichas[0x8825];
        if (ficha) {
          const gps = x.carpeta(x.u32(ficha.sitio));
          if (gps && gps.n < 60) {
            Object.values(gps.fichas).forEach((f) => { if (f.largo > 4) b.fill(0, f.sitio, f.sitio + f.largo); });
            b.fill(0, gps.p, gps.p + 2 + gps.n * 12);
          }
          // Fuera la ficha: las siguientes suben un puesto, con el enlace a la carpeta de después.
          const final = Math.min(fin, c.p + 2 + c.n * 12 + 4);
          b.copyWithin(ficha.e, ficha.e + 12, final);
          b.fill(0, final - 12, final);
          x.v.setUint16(c.p, c.n - 1, x.le);
        }
        sitio = c.siguiente;
      }
    });
    donde.xmp.forEach(([ini, fin]) => gpsEnTexto(b, ini, fin, true));
    gpsEnVideo(b, donde.tipo, true);
    return b;
  }

  // ---------- ZIP (sin comprimir: las fotos ya lo están) ----------
  const CRC = new Uint32Array(256).map((_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ n >>> 1 : n >>> 1;
    return n;
  });
  function crc32(b) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ c >>> 8;
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  const ficha = (campos) => {                             // [[valor, bytes]…] → bytes, del menos al más significativo
    const b = new Uint8Array(campos.reduce((n, c) => n + c[1], 0));
    let p = 0;
    campos.forEach(([valor, bytes]) => { for (let i = 0; i < bytes; i++) b[p++] = Math.floor(valor / Math.pow(256, i)) & 255; });
    return b;
  };

  /** [{nombre, datos (Blob), largo, crc, fecha (Date)}] → las partes del archivo ZIP. */
  function zip(archivos) {
    const cuerpo = [], indice = [];
    let sitio = 0, largoIndice = 0;
    archivos.forEach((a) => {
      const nombre = new TextEncoder().encode(a.nombre), d = a.fecha || new Date();
      const hora = d.getHours() << 11 | d.getMinutes() << 5 | d.getSeconds() >> 1;
      const dia = Math.max(0, d.getFullYear() - 1980) << 9 | d.getMonth() + 1 << 5 | d.getDate();
      const comun = [[20, 2], [0x0800, 2], [0, 2], [hora, 2], [dia, 2], [a.crc, 4], [a.largo, 4], [a.largo, 4], [nombre.length, 2], [0, 2]];
      const local = ficha([[0x04034B50, 4]].concat(comun));
      cuerpo.push(local, nombre, a.datos);
      const central = ficha([[0x02014B50, 4], [20, 2]].concat(comun, [[0, 2], [0, 2], [0, 2], [0, 4], [sitio, 4]]));
      indice.push(central, nombre);
      sitio += local.length + nombre.length + a.largo;
      largoIndice += central.length + nombre.length;
    });
    const n = archivos.length;
    return cuerpo.concat(indice, [ficha([[0x06054B50, 4], [0, 2], [0, 2], [n, 2], [n, 2], [largoIndice, 4], [sitio, 4], [0, 2]])]);
  }

  /** Que no haya dos archivos con el mismo nombre dentro del ZIP. */
  function nombresUnicos(nombres) {
    const vistos = {};
    return nombres.map((n) => {
      const punto = n.lastIndexOf("."), raiz = punto > 0 ? n.slice(0, punto) : n, ext = punto > 0 ? n.slice(punto) : "";
      let otro = n;
      for (let i = 2; vistos[otro.toLowerCase()]; i++) otro = `${raiz} (${i})${ext}`;
      vistos[otro.toLowerCase()] = true;
      return otro;
    });
  }

  // ---------- PDF ----------
  /** Medidas de un JPG: {ancho, alto, colores, bits} (o null si no se entiende). */
  function medidasJpeg(b) {
    const p = partesJpeg(b).partes.find((x) => x.marca >= 0xC0 && x.marca <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(x.marca));
    return p ? { bits: b[p.datos], alto: b[p.datos + 1] << 8 | b[p.datos + 2], ancho: b[p.datos + 3] << 8 | b[p.datos + 4], colores: b[p.datos + 5] } : null;
  }

  /** Dónde acaba la imagen de un JPG: detrás puede haber un vídeo o una segunda foto (iPhone, Samsung…). */
  function finJpeg(b, imagen) {
    let p = imagen;
    while (p + 4 <= b.length && b[p] === 0xFF && b[p + 1] !== 0xD9) {
      const marca = b[p + 1];
      p += 2 + (b[p + 2] << 8 | b[p + 3]);
      if (marca !== 0xDA) continue;                         // tablas entre una pasada y otra
      while (p + 1 < b.length && !(b[p] === 0xFF && b[p + 1] !== 0 && b[p + 1] !== 0xFF && (b[p + 1] < 0xD0 || b[p + 1] > 0xD7))) p++;
    }
    return b[p] === 0xFF && b[p + 1] === 0xD9 ? p + 2 : b.length;
  }

  /** El JPG sin EXIF, XMP ni otros datos (ni la ubicación): solo lo que hace falta para verlo igual. */
  function soloImagen(b) {
    const { partes: todas, imagen } = partesJpeg(b);
    const sobra = (p) => (p.marca >= 0xE1 && p.marca <= 0xEF && p.marca !== 0xE2 && p.marca !== 0xEE) || p.marca === 0xFE
      || (p.marca === 0xE2 && trozo(b, p.datos, 11) !== "ICC_PROFILE");
    const quedan = [b.subarray(0, 2)];
    let desde = 2;
    todas.forEach((p) => { if (sobra(p)) { quedan.push(b.subarray(desde, p.ini)); desde = p.fin; } });
    quedan.push(b.subarray(desde, finJpeg(b, imagen)));
    return quedan.filter((x) => x.length);
  }

  /** Cómo se coloca la foto según su orientación EXIF, en una caja de w × h con la esquina de abajo en (x, y). */
  function colocar(orientacion, x, y, w, h) {
    return ({
      2: [-w, 0, 0, h, x + w, y], 3: [-w, 0, 0, -h, x + w, y + h], 4: [w, 0, 0, -h, x, y + h],
      5: [0, -h, -w, 0, x + w, y + h], 6: [0, -h, w, 0, x, y + h], 7: [0, h, w, 0, x, y], 8: [0, h, -w, 0, x + w, y],
    })[orientacion] || [w, 0, 0, h, x, y];
  }

  const A4 = [595.28, 841.89], MARGEN = 28;
  const redondo = (n) => String(Math.round(n * 1000) / 1000);
  const enPdf = (s) => "(" + s.replace(/[^\x20-\x7E\xA0-\xFF]/g, "?").replace(/[\\()]/g, "\\$&") + ")";
  const unicode = (s) => "<FEFF" + Array.from({ length: s.length }, (_, i) => s.charCodeAt(i).toString(16).padStart(4, "0")).join("") + ">";
  const aBytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);

  /** [{jpeg: Uint8Array, ancho, alto, colores, orientacion, nombre}] → las partes del PDF, una foto por página A4. */
  function pdf(fotos, titulo, conNombre) {
    const salida = [], sitios = [];
    let largo = 0;
    const poner = (x) => { const b = typeof x === "string" ? aBytes(x) : x; salida.push(b); largo += b.length; };
    const objeto = (n, ...cosas) => { sitios[n] = largo; poner(`${n} 0 obj\n`); cosas.forEach(poner); poner("\nendobj\n"); };
    poner("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
    objeto(1, "<</Type/Catalog/Pages 2 0 R/Lang(es-ES)>>");
    objeto(2, `<</Type/Pages/Count ${fotos.length}/Kids[${fotos.map((_, i) => `${5 + i * 3} 0 R`).join(" ")}]>>`);
    objeto(3, "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>");
    objeto(4, `<</Title${unicode(titulo)}/Producer(PeritoLab - peritolab.es)>>`);
    fotos.forEach((f, i) => {
      const n = 5 + i * 3, tumbada = f.orientacion >= 5;
      const ancho = tumbada ? f.alto : f.ancho, alto = tumbada ? f.ancho : f.alto;
      const [pw, ph] = ancho > alto ? [A4[1], A4[0]] : A4;
      const pie = conNombre ? 22 : 0, cw = pw - 2 * MARGEN, ch = ph - 2 * MARGEN - pie;
      const k = Math.min(cw / ancho, ch / alto), w = ancho * k, h = alto * k;
      const x = (pw - w) / 2, y = MARGEN + pie + (ch - h) / 2;
      let dibujo = `q ${colocar(f.orientacion, x, y, w, h).map(redondo).join(" ")} cm /Foto Do Q\n`;
      if (conNombre) {
        const nombre = f.nombre.length > 90 ? f.nombre.slice(0, 87) + "..." : f.nombre;
        dibujo += `BT /Letra 10 Tf 0.29 0.29 0.32 rg ${redondo(x)} ${redondo(y - 15)} Td ${enPdf(nombre)} Tj ET\n`;
      }
      objeto(n, `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${pw} ${ph}]/Contents ${n + 1} 0 R/Resources<</XObject<</Foto ${n + 2} 0 R>>/Font<</Letra 3 0 R>>>>>>`);
      objeto(n + 1, `<</Length ${dibujo.length}>>stream\n`, dibujo, "\nendstream");
      const datos = soloImagen(f.jpeg);
      objeto(n + 2, `<</Type/XObject/Subtype/Image/Width ${f.ancho}/Height ${f.alto}/BitsPerComponent 8/ColorSpace/${f.colores === 1 ? "DeviceGray" : "DeviceRGB"}`
        + `/Filter/DCTDecode/Length ${datos.reduce((s, d) => s + d.length, 0)}>>stream\n`, ...datos, "\nendstream");
    });
    const total = 5 + fotos.length * 3, tabla = largo;
    poner(`xref\n0 ${total}\n0000000000 65535 f \n` + sitios.slice(1).map((s) => `${String(s).padStart(10, "0")} 00000 n \n`).join(""));
    poner(`trailer\n<</Size ${total}/Root 1 0 R/Info 4 0 R>>\nstartxref\n${tabla}\n%%EOF\n`);
    return salida;
  }

  // ---------- El EXIF de una foto reducida: su fecha y su cámara, sin nada más ----------
  function crearExif(foto) {
    const ascii = (s) => aBytes(s.replace(/[^\x20-\x7E]/g, "?") + "\0");
    const fecha = foto.fecha ? ascii(foto.fecha.replace(/^(\d+)-(\d+)-/, "$1:$2:")) : null;
    const uno = [[0x010F, foto.marca && ascii(foto.marca)], [0x0110, foto.modelo && ascii(foto.modelo)], [0x0112, 1], [0x0132, fecha]].filter((x) => x[1]);
    const dos = [[0x9003, fecha], [0x9004, fecha], [0x9011, foto.desfase && ascii(foto.desfase)]].filter((x) => x[1]);
    if (!fecha && uno.length < 2) return null;
    const hayDos = dos.length > 0;
    if (hayDos) uno.push([0x8769, "dos"]);
    const sitioDos = 8 + 2 + uno.length * 12 + 4;
    let datos = sitioDos + (hayDos ? 2 + dos.length * 12 + 4 : 0);
    const b = new Uint8Array(datos + uno.concat(dos).reduce((n, x) => n + (x[1].length > 4 ? x[1].length + 1 : 0), 0) + 2), v = vista(b);
    b.set([0x4D, 0x4D, 0, 42, 0, 0, 0, 8]);
    const escribir = (p, fichas) => {
      v.setUint16(p, fichas.length);
      fichas.forEach(([marca, valor], i) => {
        const e = p + 2 + i * 12;
        v.setUint16(e, marca);
        if (valor === 1) { v.setUint16(e + 2, 3); v.setUint32(e + 4, 1); v.setUint16(e + 8, 1); return; }
        if (valor === "dos") { v.setUint16(e + 2, 4); v.setUint32(e + 4, 1); v.setUint32(e + 8, sitioDos); return; }
        v.setUint16(e + 2, 2);
        v.setUint32(e + 4, valor.length);
        if (valor.length <= 4) { b.set(valor, e + 8); return; }
        v.setUint32(e + 8, datos);
        b.set(valor, datos);
        datos += valor.length + valor.length % 2;
      });
    };
    escribir(8, uno);
    if (hayDos) escribir(sitioDos, dos);
    const cabeza = aBytes("\xFF\xE1\0\0Exif\0\0"), todo = new Uint8Array(cabeza.length + datos);
    todo.set(cabeza);
    todo.set(b.subarray(0, datos), cabeza.length);
    vista(todo).setUint16(2, todo.length - 2);
    return todo;
  }

  const nucleo = { leerFoto, sinUbicacion, zip, crc32, nombresUnicos, medidasJpeg, soloImagen, pdf, crearExif, partesJpeg, esJpeg, esHeic };
  if (typeof document === "undefined") { module.exports = nucleo; return; }              // las pruebas (Node)

  // ==================== La página ====================

  const formato = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 1 });
  const peso = (n) => n >= 1e6 ? formato.format(n / 1e6) + " MB" : formato.format(Math.max(1, Math.round(n / 1e3))) + " KB";
  const plural = (n, uno, varios) => `${n.toLocaleString("es-ES")} ${n === 1 ? uno : varios}`;
  const fechaEs = (f) => f ? f.replace(/^(\d+)-(\d+)-(\d+) (\d+:\d+).*$/, "$3/$2/$1 · $4") : "Sin fecha";
  const porNombre = (a, b) => a.name.localeCompare(b.name, "es", { numeric: true, sensitivity: "base" });
  const bytesDe = async (archivo) => new Uint8Array(await archivo.arrayBuffer());

  /** Un elemento con su texto y sus atributos. Los nombres de archivo entran siempre como texto, nunca como HTML. */
  function crear(etiqueta, atributos, ...hijos) {
    const e = document.createElement(etiqueta);
    Object.entries(atributos || {}).forEach(([k, v]) => { if (k === "onclick") e.addEventListener("click", v); else e.setAttribute(k, v); });
    hijos.forEach((h) => e.append(h));
    return e;
  }

  function guardar(cosas, nombre, tipo) {
    const url = URL.createObjectURL(cosas instanceof Blob ? cosas : new Blob(cosas, { type: tipo }));
    const a = crear("a", { href: url, download: nombre });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // Al elegir una foto en el móvil, el propio teléfono puede dar una copia distinta: sin la ubicación (Android) o pasada
  // de HEIC a JPG (iPhone). Ni «no lleva ubicación» ni la huella valdrían entonces para el archivo original.
  const enMovil = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const avisoMovil = (texto) => enMovil ? [crear("p", { class: "herr-nota aviso" }, texto)] : [];

  const LIMITE = 1.5e9;                                    // más que esto no cabe con seguridad en la memoria del navegador

  /** Una foto sola se descarga tal cual; varias, en un ZIP. */
  async function guardarFotos(listas, nombreZip) {
    if (listas.length === 1) { guardar(listas[0].datos, listas[0].nombre); return; }
    const nombres = nombresUnicos(listas.map((x) => x.nombre));
    const archivos = [];
    for (let i = 0; i < listas.length; i++) {
      const b = await bytesDe(listas[i].datos);
      archivos.push({ nombre: nombres[i], datos: listas[i].datos, largo: b.length, crc: crc32(b), fecha: listas[i].fecha });
    }
    guardar(zip(archivos), nombreZip, "application/zip");
  }

  function tabla(cabeza, filas) {
    return crear("div", { class: "tabla herr-tabla", tabindex: "0", role: "region", "aria-label": "Resultado" },
      crear("table", {}, crear("thead", {}, crear("tr", {}, ...cabeza.map((c) => crear("th", { scope: "col" }, c)))),
        crear("tbody", {}, ...filas.map((f) => crear("tr", {}, ...f.map((c, i) => crear("td", { "data-label": cabeza[i] }, c)))))));
  }

  const chip = (texto, clase) => crear("span", { class: "chip " + clase }, texto);

  /**
   * Lo común: elegir o arrastrar fotos, decir por dónde va y enseñar el resultado. «trabajar(archivos, avisar)» devuelve
   * lo que se pinta; si se eligen otras fotos mientras tanto, lo anterior se descarta.
   */
  function montar(caja, trabajar) {
    const entrada = caja.querySelector("input[type=file]"), zona = caja.querySelector(".herr-zona");
    const estado = caja.querySelector(".herr-estado"), salida = caja.querySelector(".herr-salida");
    let turno = 0, ultimas = null;
    const empezar = async (archivos) => {
      const mio = ++turno;
      ultimas = archivos;
      salida.replaceChildren();
      const total = archivos.reduce((n, a) => n + a.size, 0);
      if (total > LIMITE) {
        estado.textContent = `Son ${peso(total)}: demasiado para el navegador. Prueba con menos fotos a la vez.`;
        return;
      }
      let antes = 0;
      const avisar = (hechas) => {
        if (mio !== turno) throw new Error("cambio");
        if (Date.now() - antes > 400) { antes = Date.now(); estado.textContent = `Foto ${hechas + 1} de ${archivos.length}…`; }
      };
      estado.textContent = "Leyendo las fotos…";
      try {
        const { mensaje, cosas } = await trabajar(archivos, avisar);
        if (mio !== turno) return;
        estado.textContent = mensaje;
        salida.replaceChildren(...cosas);
      } catch (error) {
        if (mio === turno) estado.textContent = "No se ha podido terminar. Prueba con menos fotos o con otro navegador (Chrome, Edge, Firefox o Safari actualizados).";
      }
    };
    entrada.addEventListener("change", () => { const a = [...entrada.files]; entrada.value = ""; if (a.length) empezar(a); });
    ["dragenter", "dragover"].forEach((t) => zona.addEventListener(t, (e) => { e.preventDefault(); zona.classList.add("encima"); }));
    ["dragleave", "drop"].forEach((t) => zona.addEventListener(t, (e) => { e.preventDefault(); zona.classList.remove("encima"); }));
    zona.addEventListener("drop", (e) => { const a = [...e.dataTransfer.files]; if (a.length) empezar(a); });
    // Si se cambia una opción (tamaño, orden…), se repite con las mismas fotos.
    caja.querySelectorAll("select, input[type=checkbox]").forEach((c) => c.addEventListener("change", () => { if (ultimas) empezar(ultimas); }));
  }

  /** Mientras se prepara la descarga, el botón lo dice y no se puede pulsar dos veces. */
  function boton(texto, hacer, clase) {
    const b = crear("button", { type: "button", class: "btn " + (clase || "btn-primary") }, texto);
    b.addEventListener("click", async () => {
      b.disabled = true;
      b.textContent = "Preparando…";
      try { await hacer(); b.textContent = texto; } catch (e) { b.textContent = "No se ha podido: prueba con menos fotos"; }
      b.disabled = false;
    });
    return b;
  }
  const acciones = (...botones) => crear("div", { class: "herr-acciones" }, ...botones);

  const HERRAMIENTAS = {
    // ¿Lleva la foto la ubicación? Y una copia sin ella.
    gps: async (archivos, avisar) => {
      const filas = [], listas = [];
      let con = 0, raras = 0;
      archivos.sort(porNombre);
      for (let i = 0; i < archivos.length; i++) {
        avisar(i);
        const a = archivos[i];
        let foto = null, limpia = null;
        try {
          const b = await bytesDe(a);
          foto = leerFoto(b);
          if (foto.ubicacion) { limpia = sinUbicacion(b); if (leerFoto(limpia).ubicacion) limpia = null; }
        } catch (e) { foto = null; }
        if (!foto || foto.tipo === "otra") {
          raras++;
          filas.push([a.name, chip("No se puede comprobar", "chip-rev"), "Solo JPG y HEIC"]);
          continue;
        }
        const quien = [foto.marca, foto.modelo].filter((x, j, l) => x && !(j === 0 && (l[1] || "").toLowerCase().startsWith(x.toLowerCase()))).join(" ");
        const datos = [fechaEs(foto.fecha), quien].filter(Boolean).join(" · ");
        if (!foto.ubicacion) { filas.push([a.name, chip("Sin ubicación", "chip-ok"), datos]); continue; }
        con++;
        const sitio = foto.gps ? `${foto.gps.lat.toFixed(5).replace(".", ",")} / ${foto.gps.lon.toFixed(5).replace(".", ",")}` : "En los datos de la foto";
        filas.push([a.name, chip("Lleva la ubicación", "chip-mal"), crear("span", {}, crear("b", {}, sitio), crear("br"), datos)]);
        if (limpia) {
          const punto = a.name.lastIndexOf("."), raiz = punto > 0 ? a.name.slice(0, punto) : a.name;
          listas.push({ nombre: `${raiz} sin ubicación${punto > 0 ? a.name.slice(punto) : ""}`, datos: new Blob([limpia], { type: a.type }), fecha: new Date(a.lastModified) });
        }
      }
      const bien = archivos.length - raras;
      const mensaje = !bien ? "Ninguna de esas fotos se puede comprobar aquí: tienen que ser JPG o HEIC."
        : con === 0 ? `${bien === 1 ? "La foto no lleva" : `Ninguna de las ${bien} fotos lleva`} la ubicación.`
          : `${con === bien ? (con === 1 ? "La foto lleva" : `Las ${con} fotos llevan`) : `${con} de ${bien} fotos ${con === 1 ? "lleva" : "llevan"}`} dentro el sitio donde se ${con === 1 ? "hizo" : "hicieron"}.`;
      const cosas = [tabla(["Foto", "Ubicación", "Qué guarda"], filas)];
      if (con < bien) cosas.push(...avisoMovil("Ojo: en el móvil, el teléfono puede quitar la ubicación al pasarle la foto al navegador. Para estar seguro, compruébalo en un ordenador con el archivo original."));
      if (listas.length) {
        cosas.push(acciones(boton(listas.length === 1 ? "Descargar sin la ubicación" : `Descargar las ${listas.length} sin la ubicación (ZIP)`, () => guardarFotos(listas, "fotos sin ubicación.zip"))),
          crear("p", { class: "herr-nota" }, "Son copias con la misma calidad, su fecha y su hora. Guarda aparte los originales."));
      }
      return { mensaje, cosas };
    },

    // La huella SHA-256 de cada foto.
    huella: async (archivos, avisar) => {
      const lista = [];
      archivos.sort(porNombre);
      for (let i = 0; i < archivos.length; i++) {
        avisar(i);
        const a = archivos[i];
        try {
          const b = await bytesDe(a), h = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
          let fecha = "";
          try { fecha = leerFoto(b).fecha; } catch (e) { fecha = ""; }
          lista.push({ nombre: a.name, bytes: a.size, fecha, huella: Array.from(h, (x) => x.toString(16).padStart(2, "0")).join("") });
        } catch (e) { lista.push({ nombre: a.name, bytes: a.size, fecha: "", huella: "" }); }
      }
      const buenas = lista.filter((x) => x.huella);
      const filas = lista.map((x, i) => [String(i + 1), x.nombre, fechaEs(x.fecha), x.huella ? crear("code", { class: "herr-huella" }, x.huella) : "No se ha podido leer"]);
      const celda = (s) => '"' + String(s).replace(/"/g, '""') + '"';
      const csv = "\uFEFF" + [["Nº", "Archivo", "Fecha de la foto", "Tamaño en bytes", "Huella SHA-256"]]
        .concat(lista.map((x, i) => [i + 1, x.nombre, x.fecha, x.bytes, x.huella])).map((f) => f.map(celda).join(";")).join("\r\n") + "\r\n";
      const texto = lista.map((x, i) => `${i + 1}. ${x.nombre}\r\n   ${x.fecha ? fechaEs(x.fecha) + "\r\n   " : ""}SHA-256: ${x.huella || "no se ha podido leer"}`).join("\r\n");
      const copiar = crear("button", { type: "button", class: "btn btn-ghost" }, "Copiar la lista");
      copiar.addEventListener("click", () => navigator.clipboard.writeText(texto).then(() => { copiar.textContent = "Copiada"; }, () => { copiar.textContent = "Usa «Guardar para Excel»"; }));
      // ¿Coincide con una huella que ya tenías apuntada?
      const campo = crear("input", { type: "text", class: "fi", id: "huella-apuntada", autocomplete: "off", spellcheck: "false", placeholder: "Pega aquí los 64 caracteres" });
      const dice = crear("p", { class: "herr-nota", role: "status" });
      campo.addEventListener("input", () => {
        const h = campo.value.replace(/[^0-9a-f]/gi, "").toLowerCase();
        const cual = buenas.find((x) => x.huella === h);
        dice.textContent = !campo.value.trim() ? "" : h.length !== 64 ? `Una huella SHA-256 tiene 64 caracteres; ahí hay ${h.length}.`
          : cual ? `Coincide con ${cual.nombre}: el archivo no ha cambiado desde que se apuntó esa huella.`
            : "No coincide con ninguna de estas fotos: o es otra foto, o el archivo ha cambiado.";
        dice.className = "herr-nota" + (h.length === 64 ? cual ? " bien" : " mal" : "");
      });
      return {
        mensaje: buenas.length === lista.length ? `${plural(buenas.length, "huella calculada", "huellas calculadas")}.` : `${buenas.length} de ${lista.length} huellas calculadas; el resto no se ha podido leer.`,
        cosas: [tabla(["Nº", "Archivo", "Se hizo", "Huella SHA-256"], filas),
          ...avisoMovil("Ojo: en el móvil, el teléfono puede darle al navegador una copia distinta de la foto (sin ubicación o pasada a JPG), y su huella no sería la del original. Para el informe, calcúlala en un ordenador con los archivos originales."), acciones(boton("Guardar para Excel", async () => guardar([csv], "huellas SHA-256.csv", "text/csv")), copiar),
          crear("div", { class: "herr-campo" }, crear("label", { for: "huella-apuntada" }, "¿Tienes una huella apuntada? Comprueba si coincide"), campo, dice)],
      };
    },

    // Varias fotos en un PDF, una por página.
    pdf: async (archivos, avisar, caja) => {
      const orden = caja.querySelector("[name=orden]").value, conNombre = caja.querySelector("[name=nombres]").checked;
      const fotos = [], fuera = [];
      archivos.sort(porNombre);
      for (let i = 0; i < archivos.length; i++) {
        avisar(i);
        const a = archivos[i];
        try {
          let b = await bytesDe(a), m = esJpeg(b) ? medidasJpeg(b) : null;
          const datos = leerFoto(b);
          let orientacion = datos.orientacion;
          if (!m || m.bits !== 8 || (m.colores !== 1 && m.colores !== 3)) {     // PNG, WebP… : se pasa antes a JPG
            const lienzo = await dibujar(a, Infinity);
            b = await bytesDe(await aJpeg(lienzo, .92));
            m = medidasJpeg(b);
            orientacion = 1;
          }
          fotos.push({ jpeg: b, ancho: m.ancho, alto: m.alto, colores: m.colores, orientacion, nombre: a.name, cuando: datos.fecha || "9999" });
        } catch (e) { fuera.push(a.name); }
      }
      if (orden === "fecha") fotos.sort((x, y) => x.cuando < y.cuando ? -1 : x.cuando > y.cuando ? 1 : 0);
      if (!fotos.length) return { mensaje: "El navegador no puede abrir esas fotos. Si son HEIC del iPhone, pásalas antes a JPG.", cosas: [ayudaHeic()] };
      const hecho = new Blob(pdf(fotos, "Fotos", conNombre), { type: "application/pdf" });
      const cosas = [acciones(boton("Descargar el PDF", async () => guardar(hecho, "fotos.pdf")))];
      if (fuera.length) cosas.push(crear("p", { class: "herr-nota mal" }, `Fuera del PDF: ${plural(fuera.length, "archivo que el navegador no puede abrir", "archivos que el navegador no puede abrir")} (${fuera.slice(0, 5).join(", ")}${fuera.length > 5 ? "…" : ""}).`), ayudaHeic());
      return { mensaje: `PDF listo: ${plural(fotos.length, "página", "páginas")}, ${peso(hecho.size)}.`, cosas };
    },

    // Fotos más ligeras, con su fecha y sin la ubicación.
    peso: async (archivos, avisar, caja) => {
      const lado = Number(caja.querySelector("[name=lado]").value) || Infinity, tope = Number(caja.querySelector("[name=tope]").value) || Infinity;
      const filas = [], listas = [], fuera = [];
      let antes = 0, despues = 0;
      archivos.sort(porNombre);
      for (let i = 0; i < archivos.length; i++) {
        avisar(i);
        const a = archivos[i];
        try {
          const b = await bytesDe(a), datos = leerFoto(b), exif = crearExif(datos), sobra = exif ? exif.length : 0;
          let medida = lado, calidad = .82, lienzo = await dibujar(a, medida), foto = await aJpeg(lienzo, calidad);
          while (foto.size + sobra > tope && Math.max(lienzo.width, lienzo.height) > 480) {   // baja la calidad y, si no basta, el tamaño
            if (calidad > .56) calidad -= .08;
            else { medida = Math.round(Math.max(lienzo.width, lienzo.height) * .85); calidad = .74; lienzo = await dibujar(a, medida); }
            foto = await aJpeg(lienzo, calidad);
          }
          const j = await bytesDe(foto);
          let nueva = exif ? new Blob([j.subarray(0, 2), exif, j.subarray(2)], { type: "image/jpeg" }) : foto;
          let nota = `${lienzo.width} × ${lienzo.height}`;
          if (nueva.size >= a.size && esJpeg(b) && a.size <= tope) { nueva = new Blob([sinUbicacion(b)], { type: "image/jpeg" }); nota = "Ya era ligera: se queda igual"; }
          antes += a.size;
          despues += nueva.size;
          listas.push({ nombre: a.name.replace(/\.[^.]+$/, "") + ".jpg", datos: nueva, fecha: new Date(a.lastModified) });
          filas.push([a.name, peso(a.size), crear("span", {}, crear("b", {}, peso(nueva.size)), crear("br"), nota), nueva.size < a.size ? `−${Math.round(100 - nueva.size * 100 / a.size)} %` : "—"]);
        } catch (e) {
          fuera.push(a.name);
          filas.push([a.name, peso(a.size), "El navegador no puede abrirla", "—"]);
        }
      }
      if (!listas.length) return { mensaje: "El navegador no puede abrir esas fotos. Si son HEIC del iPhone, pásalas antes a JPG.", cosas: [ayudaHeic()] };
      const cosas = [tabla(["Foto", "Antes", "Ahora", "Ahorro"], filas), acciones(boton(listas.length === 1 ? "Descargar la foto" : `Descargar las ${listas.length} fotos (ZIP)`, () => guardarFotos(listas, "fotos ligeras.zip"))),
        crear("p", { class: "herr-nota" }, "Conservan la fecha y la hora, y no llevan la ubicación GPS. Los originales no se tocan.")];
      if (fuera.length) cosas.push(ayudaHeic());
      return { mensaje: `De ${peso(antes)} a ${peso(despues)}${despues < antes ? `: un ${Math.round(100 - despues * 100 / antes)} % menos` : ""}.`, cosas };
    },
  };

  const ayudaHeic = () => crear("p", { class: "herr-nota" }, "Las HEIC del iPhone solo las abre Safari. En Windows, ",
    crear("a", { href: "conversor.html" }, "PeritoLab Conversor"), " las pasa a JPG gratis y sin subirlas a internet.");

  /** La foto dibujada, ya derecha y con el lado mayor como mucho de «lado» píxeles. */
  async function dibujar(archivo, lado) {
    const imagen = await createImageBitmap(archivo);         // ya la gira según su orientación
    const k = Math.min(1, lado / Math.max(imagen.width, imagen.height));
    const lienzo = document.createElement("canvas");
    lienzo.width = Math.max(1, Math.round(imagen.width * k));
    lienzo.height = Math.max(1, Math.round(imagen.height * k));
    const c = lienzo.getContext("2d");
    c.fillStyle = "#fff";                                    // un PNG transparente, sobre blanco
    c.fillRect(0, 0, lienzo.width, lienzo.height);
    c.imageSmoothingQuality = "high";
    c.drawImage(imagen, 0, 0, lienzo.width, lienzo.height);
    imagen.close();
    return lienzo;
  }
  const aJpeg = (lienzo, calidad) => new Promise((bien, mal) => lienzo.toBlob((x) => x ? bien(x) : mal(new Error("sin imagen")), "image/jpeg", calidad));

  document.querySelectorAll("[data-herramienta]").forEach((caja) => {
    const trabajo = HERRAMIENTAS[caja.getAttribute("data-herramienta")];
    if (trabajo) montar(caja, (archivos, avisar) => trabajo(archivos, avisar, caja));
  });
})();
