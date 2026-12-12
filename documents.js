// Document builders (Word + PDF) with three designed themes.
// Fonts: Figtree and Fraunces (SIL Open Font License) are embedded in PDFs. Word files use Calibri/Cambria,
// which every Word install has, so nothing depends on fonts being embedded.
import PDFDocument from "pdfkit";
import ExcelJS from "exceljs";
import { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, LevelFormat, AlignmentType,
  Footer, PageNumber, BorderStyle, ShadingType, HeadingLevel, TableLayoutType, TabStopType } from "docx";
import { fileURLToPath } from "node:url";
import { isTotalRow } from "./quality.js";

const fontFile = (pkg, name) => fileURLToPath(new URL(`./node_modules/@fontsource/${pkg}/files/${pkg}-latin-${name}.woff`, import.meta.url));
const FONTS = {
  Sans: fontFile("figtree", "400-normal"), SansB: fontFile("figtree", "700-normal"), SansI: fontFile("figtree", "400-italic"),
  Serif: fontFile("fraunces", "400-normal"), SerifB: fontFile("fraunces", "600-normal"),
};

// accent = main colour, ink = text, soft = table stripe / tint, muted = footer and captions.
export const THEMES = {
  modern:    { accent: "0F766E", ink: "1F2933", soft: "EEF6F5", muted: "6B7780", head: "Sans",  headB: "SansB",  wordHead: "Calibri", wordBody: "Calibri" },
  classic:   { accent: "7A3E2B", ink: "2B2622", soft: "F7F1EC", muted: "8A7F77", head: "Serif", headB: "SerifB", wordHead: "Cambria", wordBody: "Calibri" },
  executive: { accent: "1E3A5F", ink: "1B2430", soft: "EDF1F6", muted: "5F6B7A", head: "Sans",  headB: "SansB",  wordHead: "Calibri", wordBody: "Calibri" },
};
// The green Modern theme is used for every document. Classic and Executive stay defined above if you want them back.
export const themeFor = () => "modern";

const blocks = d => (Array.isArray(d.blocks) ? d.blocks : []);
// "Label: text" bullets (such as the categories in a CV's skills list) get a bold label.
const LABEL = /^([^:.;]{2,40}):\s+([\s\S]+)$/;
const splitLabel = s => { const m = LABEL.exec(String(s ?? "")); return m ? [m[1] + ":", " " + m[2]] : null; };
const str = v => String(v ?? "");
// Right-to-left scripts (Arabic, Hebrew, Persian, Urdu...). Word files mark these paragraphs, runs and tables as right-to-left.
const isRtl = s => /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(str(s));

// ---------------- Word ----------------
const W = 9638; // A4 content width in DXA with 2 cm margins
const fontOf = n => ({ ascii: n, hAnsi: n, cs: "Arial" }); // cs = the font Word uses for Arabic, Hebrew and other complex scripts
const BOLD = { bold: true, boldComplexScript: true };
export async function toDocx(d, themeName = "modern", opts = {}) {
  const t = THEMES[themeName] || THEMES.modern;
  // One run per line, so line breaks inside a paragraph (a letter's address block) survive in Word.
  const runs = (text, o = {}) => str(text).split(/\r?\n/).map((ln, i) => new TextRun({ text: ln, ...(isRtl(ln) ? { rightToLeft: true } : {}), ...(i ? { break: 1 } : {}), ...o }));
  const run = (text, o = {}) => runs(text, o)[0];
  const para = (text, po = {}, ro = {}) => new Paragraph({ ...(isRtl(text) ? { bidirectional: true } : {}), ...po, children: runs(text, ro) });
  const kids = [];
  if (!opts.letter) kids.push(para(d.title || "Document", { heading: HeadingLevel.TITLE })); // a letter has no title block: the file name comes from the title, the page starts with the sender
  for (const b of blocks(d)) {
    if (b.type === "heading") kids.push(para(b.text, { heading: HeadingLevel.HEADING_1 }));
    else if (b.type === "entry") { // job / education line: bold title, dates on the right, employer underneath; kept together with what follows
      kids.push(new Paragraph({ ...(isRtl(b.title) ? { bidirectional: true } : {}), keepNext: true, spacing: { before: 200, after: 0 }, tabStops: [{ type: TabStopType.RIGHT, position: W }],
        children: [run(b.title, { ...BOLD, size: 23 }), ...(b.dates ? [run("\t" + b.dates, { color: t.muted, size: 20 })] : [])] }));
      if (b.subtitle) kids.push(para(b.subtitle, { keepNext: true, spacing: { before: 0, after: 80 } }, { color: t.muted, italics: true }));
    }
    else if (b.type === "bullets") for (const i of b.items || []) { const l = splitLabel(i); kids.push(new Paragraph({ ...(isRtl(i) ? { bidirectional: true } : {}), numbering: { reference: "bul", level: 0 }, spacing: { after: 60 }, children: l ? [...runs(l[0], BOLD), ...runs(l[1])] : runs(i) })); }
    else if (b.type === "table" && b.rows?.length) {
      const n = Math.max(...b.rows.map(r => r.length)), w = Math.floor(W / n);
      const edge = { style: BorderStyle.SINGLE, size: 4, color: "D5DBE0" };
      const rtlTable = b.rows.some(r => (r || []).some(isRtl));
      kids.push(new Table({
        ...(rtlTable ? { visuallyRightToLeft: true } : {}),
        width: { size: w * n, type: WidthType.DXA }, columnWidths: Array(n).fill(w), layout: TableLayoutType.FIXED,
        borders: { top: edge, bottom: edge, left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE }, insideHorizontal: edge, insideVertical: { style: BorderStyle.NONE } },
        rows: b.rows.map((r, ri) => new TableRow({
          tableHeader: ri === 0, cantSplit: true,
          children: Array.from({ length: n }, (_, i) => new TableCell({
            width: { size: w, type: WidthType.DXA },
            margins: { top: 90, bottom: 90, left: 120, right: 120 },
            shading: ri === 0 ? { type: ShadingType.CLEAR, fill: t.accent, color: "auto" } : ri % 2 === 0 ? { type: ShadingType.CLEAR, fill: t.soft, color: "auto" } : undefined,
            children: [para(r[i] ?? "", {}, ri === 0 ? { ...BOLD, color: "FFFFFF" } : isTotalRow(r) ? BOLD : {})],
          })),
        })),
      }));
      kids.push(new Paragraph({ spacing: { after: 120 }, children: [] }));
    } else kids.push(para(b.text, { spacing: { after: 160, line: 300 } }));
  }
  return Packer.toBuffer(new Document({
    title: str(d.title || "Document"),
    styles: {
      default: { document: { run: { font: fontOf(t.wordBody), size: 22, sizeComplexScript: 22, color: t.ink } } },
      paragraphStyles: [
        { id: "Title", name: "Title", basedOn: "Normal", run: { font: fontOf(t.wordHead), size: 52, sizeComplexScript: 52, ...BOLD, color: t.accent },
          paragraph: { spacing: { before: 0, after: 320 }, keepNext: true, ...(opts.plain ? {} : { border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: t.accent, space: 8 } } }) } }, // plain (CV) = no decorative rule
        { id: "Heading1", name: "Heading 1", basedOn: "Normal", next: "Normal", quickFormat: true, run: { font: fontOf(t.wordHead), size: 30, sizeComplexScript: 30, ...BOLD, color: t.accent },
          paragraph: { spacing: { before: 360, after: 120 }, keepNext: true, outlineLevel: 0 } },
      ],
    },
    numbering: { config: [{ reference: "bul", levels: [{ level: 0, format: LevelFormat.BULLET, text: "•", alignment: AlignmentType.LEFT, style: { run: { color: t.accent }, paragraph: { indent: { left: 540, hanging: 270 } } } }] }] },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1134, bottom: 1134, left: 1134, right: 1134 } } },
      ...(opts.letter ? {} : { footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [
        new TextRun({ children: ["Page ", PageNumber.CURRENT, " of ", PageNumber.TOTAL_PAGES], size: 18, color: t.muted }) ] })] }) } }),
      children: kids,
    }],
  }));
}

// ---------------- PDF ----------------
export function toPdf(d, themeName = "modern", opts = {}) {
  const t = THEMES[themeName] || THEMES.modern, hex = c => "#" + c;
  return new Promise((resolve, reject) => {
    const M = 56, pdf = new PDFDocument({ size: "A4", margins: { top: 64, bottom: 64, left: M, right: M }, bufferPages: true, info: { Title: str(d.title || "Document") } });
    const chunks = []; pdf.on("data", c => chunks.push(c)); pdf.on("end", () => resolve(Buffer.concat(chunks))); pdf.on("error", reject);
    for (const [k, v] of Object.entries(FONTS)) pdf.registerFont(k, v);
    const CW = pdf.page.width - 2 * M, bottom = () => pdf.page.height - 64;

    if (!opts.plain && !opts.letter) pdf.rect(0, 0, pdf.page.width, 10).fill(hex(t.accent)); // plain (CV) and letters = no decorative bar or rule
    if (opts.letter) pdf.y = 64; // a letter starts straight with the sender: no title block
    else {
      pdf.y = 56;
      pdf.font(t.headB).fontSize(26).fillColor(hex(t.accent)).text(str(d.title || "Document"), M, pdf.y, { width: CW, lineGap: 2 });
      pdf.moveDown(0.5);
      if (!opts.plain) pdf.moveTo(M, pdf.y).lineTo(M + 56, pdf.y).lineWidth(3).stroke(hex(t.accent));
      pdf.moveDown(1);
    }

    for (const b of blocks(d)) {
      if (b.type === "heading") {
        if (pdf.y + 60 > bottom()) pdf.addPage();
        pdf.moveDown(0.6).font(t.headB).fontSize(15).fillColor(hex(t.accent)).text(str(b.text), M, pdf.y, { width: CW }).moveDown(0.3);
      } else if (b.type === "entry") {
        if (pdf.y + 70 > bottom()) pdf.addPage(); // never leave a job title alone at the bottom of a page
        pdf.moveDown(0.5);
        const y = pdf.y; pdf.font("Sans").fontSize(9.5);
        const dw = b.dates ? pdf.widthOfString(str(b.dates)) : 0;
        pdf.font("SansB").fontSize(11).fillColor(hex(t.ink)).text(str(b.title), M, y, { width: CW - dw - (dw ? 14 : 0), lineGap: 2 });
        const yAfter = pdf.y;
        if (dw) pdf.font("Sans").fontSize(9.5).fillColor(hex(t.muted)).text(str(b.dates), M + CW - dw, y + 1.5, { width: dw + 2, lineBreak: false });
        pdf.x = M; pdf.y = yAfter;
        if (b.subtitle) pdf.font("SansI").fontSize(10).fillColor(hex(t.muted)).text(str(b.subtitle), M, pdf.y + 1, { width: CW });
        pdf.moveDown(0.4);
      } else if (b.type === "bullets") {
        pdf.font("Sans").fontSize(10.5).fillColor(hex(t.ink));
        for (const i of b.items || []) {
          const l = splitLabel(i);
          const y = pdf.y, h = pdf.heightOfString(str(i), { width: CW - 16, lineGap: 3 });
          if (y + h > bottom()) pdf.addPage();
          const y2 = pdf.y;
          pdf.circle(M + 4, y2 + 6, 2).fill(hex(t.accent));
          pdf.fillColor(hex(t.ink));
          if (l) pdf.font("SansB").text(l[0], M + 16, y2, { width: CW - 16, lineGap: 3, continued: true }).font("Sans").text(l[1], { lineGap: 3 });
          else pdf.font("Sans").text(str(i), M + 16, y2, { width: CW - 16, lineGap: 3 });
          pdf.moveDown(0.3);
        }
        pdf.moveDown(0.3);
      } else if (b.type === "table" && b.rows?.length) {
        const n = Math.max(...b.rows.map(r => r.length)), w = CW / n;
        const drawRow = (r, ri) => {
          const cells = Array.from({ length: n }, (_, i) => str(r[i] ?? ""));
          const bold = ri === 0 || isTotalRow(r); // the Total row of a table is bold
          pdf.font(bold ? "SansB" : "Sans").fontSize(9.5);
          const h = Math.max(...cells.map(c => pdf.heightOfString(c, { width: w - 16 }))) + 14;
          return { cells, h, ri, bold };
        };
        const place = ({ cells, h, ri, bold }) => {
          const y = pdf.y;
          if (ri === 0) pdf.rect(M, y, CW, h).fill(hex(t.accent));
          else if (ri % 2 === 0) pdf.rect(M, y, CW, h).fill(hex(t.soft));
          if (ri > 0) pdf.moveTo(M, y + h).lineTo(M + CW, y + h).lineWidth(0.5).stroke("#D5DBE0");
          cells.forEach((c, i) => pdf.fillColor(ri === 0 ? "#FFFFFF" : hex(t.ink)).font(bold ? "SansB" : "Sans").fontSize(9.5).text(c, M + i * w + 8, y + 7, { width: w - 16 }));
          pdf.x = M; pdf.y = y + h;
        };
        const head = drawRow(b.rows[0], 0);
        b.rows.forEach((r, ri) => {
          const row = drawRow(r, ri);
          if (pdf.y + row.h > bottom()) { pdf.addPage(); pdf.y = 64; if (ri > 0) place(head); }
          place(row);
        });
        pdf.moveDown(1);
      } else {
        pdf.font("Sans").fontSize(10.5).fillColor(hex(t.ink)).text(str(b.text), M, pdf.y, { width: CW, lineGap: 4 }).moveDown(0.7);
      }
    }
    // Page numbers once the page count is known.
    const range = pdf.bufferedPageRange();
    for (let i = 0; i < (opts.letter && range.count === 1 ? 0 : range.count); i++) { // a one-page letter has no page number
      pdf.switchToPage(range.start + i);
      pdf.page.margins.bottom = 0; // lets the footer sit in the margin without creating a new page
      pdf.font("Sans").fontSize(8.5).fillColor(hex(t.muted)).text(`Page ${i + 1} of ${range.count}`, M, pdf.page.height - 40, { width: CW, align: "right", lineBreak: false });
    }
    pdf.end();
  });
}

// ---------------- Excel ----------------
// ---- Excel: each table becomes a sheet; other text goes to a Notes sheet ----
// Numbers become real numbers only when Excel can store every digit exactly (up to 15) and the text is a plain number.
// Long identifiers stay text, so nothing is rounded; decimals keep the places they were written with (1200.50 stays 1,200.50).
const cell = c => {
  const s = String(c ?? "").trim();
  if (!/^-?\d+(\.\d+)?$/.test(s) || /^-?0\d/.test(s)) return s;
  if (s.replace(/\D/g, "").replace(/^0+/, "").length > 15) return s;
  return Number(s);
};
const decimalPlaces = s => (s.split(".")[1] || "").length;
export async function toXlsx(d, themeName = "modern") {
  const t = THEMES[themeName] || THEMES.modern, wb = new ExcelJS.Workbook(); let n = 0; const notes = [];
  if (d.title) notes.push(String(d.title));
  for (const b of blocks(d)) {
    if (b.type === "table" && b.rows?.length) {
      const ws = wb.addWorksheet("Table " + ++n, { views: [{ state: "frozen", ySplit: 1 }] });
      b.rows.forEach(r => {
        const row = ws.addRow(r.map(cell));
        r.forEach((v, i) => { const c = row.getCell(i + 1), s = String(v ?? "").trim(); if (typeof c.value === "number" && s.includes(".")) c.numFmt = "0." + "0".repeat(decimalPlaces(s)); });
      });
      ws.eachRow(row => row.eachCell(c => {
        c.font = { name: "Calibri", size: 11, bold: row.number === 1, color: { argb: "FF" + (row.number === 1 ? "FFFFFF" : t.ink) } };
        c.alignment = { vertical: "middle", wrapText: true, horizontal: typeof c.value === "number" ? "right" : "left" };
        c.border = { bottom: { style: "thin", color: { argb: "FFD5DBE0" } } };
        if (row.number === 1) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + t.accent } };
        else if (row.number % 2 === 0) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + t.soft } };
      }));
      ws.getRow(1).height = 24;
      ws.columns.forEach(col => { let m = 10; col.eachCell(c => { m = Math.max(m, String(c.value ?? "").length + 3); }); col.width = Math.min(m, 60); });
    } else if (b.type === "entry") notes.push([b.title, b.subtitle, b.dates].filter(Boolean).join(" | "));
    else if (b.type === "bullets") notes.push(...(b.items || []).map(String));
    else if (b.text) notes.push(String(b.text));
  }
  if (!n || notes.length > 1) {
    const ws = wb.addWorksheet("Notes");
    notes.forEach((x, i) => { const r = ws.addRow([x]); r.font = { name: "Calibri", size: i === 0 && d.title ? 14 : 11, bold: i === 0 && !!d.title, color: { argb: "FF" + (i === 0 && d.title ? t.accent : t.ink) } }; r.alignment = { wrapText: true, vertical: "top" }; });
    ws.getColumn(1).width = 90;
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}