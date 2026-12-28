// 사진의 촬영 시각(EXIF DateTimeOriginal)을 읽습니다.
// EXIF가 없으면 호출한 쪽에서 현재 시각으로 대체합니다.

function readAscii(view, bytes, offset, length) {
  let s = '';
  const end = Math.min(bytes.byteLength, offset + length);
  for (let i = offset; i < end; i++) {
    const c = bytes[i];
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s.trim();
}

function parseExifDateString(s) {
  // "YYYY:MM:DD HH:MM:SS"
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s || '');
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  if (isNaN(d.getTime())) return null;
  if (+m[1] < 1990 || d.getTime() > Date.now() + 86400000) return null; // 비정상 값 방어
  return d;
}

/**
 * JPEG ArrayBuffer에서 EXIF 촬영 시각과 회전 정보를 읽습니다.
 * @param {ArrayBuffer} buffer
 * @returns {{takenAt: Date|null, orientation: number|null}}
 */
export function parseExif(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) return { takenAt: null, orientation: null };

  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xFF) break;
    const marker = bytes[offset + 1];
    if (marker === 0xDA || marker === 0xD9) break; // 이미지 데이터 시작
    const len = view.getUint16(offset + 2, false);
    if (len < 2) break;
    if (marker === 0xE1) {
      const segStart = offset + 4;
      // "Exif\0\0"
      if (bytes[segStart] === 0x45 && bytes[segStart + 1] === 0x78 && bytes[segStart + 2] === 0x69 && bytes[segStart + 3] === 0x66) {
        const tiff = segStart + 6;
        const little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
        const big = bytes[tiff] === 0x4D && bytes[tiff + 1] === 0x4D;
        if (!little && !big) return { takenAt: null, orientation: null };
        const u16 = (o) => view.getUint16(o, little);
        const u32 = (o) => view.getUint32(o, little);
        if (u16(tiff + 2) !== 42) return { takenAt: null, orientation: null };
        const ifd0 = tiff + u32(tiff + 4);

        let orientation = null;
        let dateTime = null;
        let exifIfd = null;
        const readIfd = (start, cb) => {
          if (start + 2 > bytes.length) return;
          const count = u16(start);
          for (let i = 0; i < count; i++) {
            const e = start + 2 + i * 12;
            if (e + 12 > bytes.length) return;
            const tag = u16(e);
            const type = u16(e + 2);
            const cnt = u32(e + 4);
            cb(tag, type, cnt, e + 8);
          }
        };
        readIfd(ifd0, (tag, type, cnt, valOff) => {
          if (tag === 0x0112 && type === 3) orientation = u16(valOff);
          else if (tag === 0x0132 && type === 2 && cnt >= 19) {
            const str = readAscii(view, bytes, cnt <= 4 ? valOff : tiff + u32(valOff), cnt);
            dateTime = parseExifDateString(str) || dateTime;
          } else if (tag === 0x8769 && type === 4) exifIfd = tiff + u32(valOff);
        });
        let dateOriginal = null;
        let dateDigitized = null;
        if (exifIfd) {
          readIfd(exifIfd, (tag, type, cnt, valOff) => {
            if ((tag === 0x9003 || tag === 0x9004) && type === 2 && cnt >= 19) {
              const str = readAscii(view, bytes, tiff + u32(valOff), cnt);
              const d = parseExifDateString(str);
              if (tag === 0x9003) dateOriginal = d || dateOriginal;
              else dateDigitized = d || dateDigitized;
            }
          });
        }
        return { takenAt: dateOriginal || dateDigitized || dateTime || null, orientation };
      }
    }
    offset += 2 + len;
  }
  return { takenAt: null, orientation: null };
}

/**
 * 사진 파일에서 촬영 시각을 읽습니다. EXIF가 없으면 지금 시각을 돌려줍니다.
 * @param {File|Blob} file
 * @returns {Promise<{takenAt: Date, source: 'exif'|'now'}>}
 */
export async function getPhotoTime(file) {
  try {
    const head = file.slice(0, Math.min(file.size, 512 * 1024));
    const buf = await head.arrayBuffer();
    const ex = parseExif(buf);
    if (ex.takenAt) return { takenAt: ex.takenAt, source: 'exif' };
  } catch (_) {
    // EXIF를 못 읽으면 현재 시각으로 기록
  }
  return { takenAt: new Date(), source: 'now' };
}
