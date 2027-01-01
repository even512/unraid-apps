// Gerade genug MP4, um Videodaten von Tondaten zu unterscheiden: Bleibt nur das Bild stehen, laeuft der Ton
// im selben Strom weiter und wuerde den Ausfall verdecken.

/** Nummern der Videospuren aus dem Kopfstueck (ftyp + moov): je Spur erst tkhd mit Nummer, dann hdlr mit Art. */
function videoTracks(init) {
  const ids = new Set();
  let at = 0;
  for (;;) {
    const tkhd = init.indexOf('tkhd', at, 'latin1');
    if (tkhd === -1) return ids;
    const hdlr = init.indexOf('hdlr', tkhd, 'latin1');
    const idAt = tkhd + (init[tkhd + 4] === 1 ? 24 : 16);
    if (hdlr === -1 || hdlr + 16 > init.length || idAt + 4 > init.length) return ids;
    if (init.toString('latin1', hdlr + 12, hdlr + 16) === 'vide') ids.add(init.readUInt32BE(idAt));
    at = hdlr;
  }
}

export class VideoDetector {
  #ids = new Set();

  /** Ist dieses Stueck Bildmaterial? Ohne erkannte Videospur zaehlt jedes Stueck. */
  isVideo(chunk) {
    const type = chunk.toString('latin1', 4, 8);
    if (type === 'ftyp') {
      this.#ids = videoTracks(chunk);
      return false;
    }
    if (type !== 'moof') return false;
    const tfhd = chunk.subarray(0, 256).indexOf('tfhd', 0, 'latin1');
    if (tfhd === -1 || tfhd + 12 > chunk.length) return false;
    return this.#ids.size === 0 || this.#ids.has(chunk.readUInt32BE(tfhd + 8));
  }
}
