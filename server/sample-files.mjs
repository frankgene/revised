import { crc32, deflateRawSync } from 'node:zlib';

function zipText(entries) {
  const localParts = [];
  const directoryParts = [];
  let offset = 0;

  for (const [filename, contents] of Object.entries(entries)) {
    const name = Buffer.from(filename);
    const original = Buffer.from(contents);
    const data = deflateRawSync(original);
    const checksum = crc32(original);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(original.length, 22);
    local.writeUInt16LE(name.length, 26);

    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(8, 10);
    directory.writeUInt16LE(33, 14);
    directory.writeUInt32LE(checksum, 16);
    directory.writeUInt32LE(data.length, 20);
    directory.writeUInt32LE(original.length, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(offset, 42);

    localParts.push(local, name, data);
    directoryParts.push(directory, name);
    offset += local.length + name.length + data.length;
  }

  const directory = Buffer.concat(directoryParts);
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50, 0);
  footer.writeUInt16LE(Object.keys(entries).length, 8);
  footer.writeUInt16LE(Object.keys(entries).length, 10);
  footer.writeUInt32LE(directory.length, 12);
  footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, directory, footer]);
}

export function sampleWord() {
  return zipText({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:b/><w:sz w:val="36"/></w:rPr><w:t>Revised manuscript</w:t></w:r></w:p><w:p><w:r><w:t>Spatial representation learning for large-scale spatial omics</w:t></w:r></w:p><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Revision notes</w:t></w:r></w:p><w:p><w:r><w:t>The revision clarifies how the comparison methods were selected and lists the datasets and evaluation metrics in the Methods section.</w:t></w:r></w:p><w:sectPr/></w:body></w:document>',
  });
}

export function samplePdf() {
  const stream = 'BT /F1 24 Tf 72 742 Td (Editorial decision letter) Tj /F1 12 Tf 0 -35 Td (Dear authors,) Tj 0 -27 Td (Thank you for submitting your manuscript.) Tj 0 -22 Td (Please address the points raised by the editor and each reviewer.) Tj 0 -22 Td (Include the revised wording and its location where appropriate.) Tj 0 -35 Td (Sincerely,) Tj 0 -20 Td (The Editorial Office) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];

  let pdf = '%PDF-1.4\n';
  let references = '0000000000 65535 f \n';
  for (const [index, object] of objects.entries()) {
    references += `${String(Buffer.byteLength(pdf)).padStart(10, '0')} 00000 n \n`;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const crossReferenceOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n${references}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${crossReferenceOffset}\n%%EOF\n`;
  return Buffer.from(pdf);
}

export function sampleNotes() {
  return Buffer.from('修订记录\n\n• 汇总编辑与审稿人的意见。\n• 在回复中标明修改后的页码或章节。\n• 更新正文、补充材料和图表版本。\n• 核对引文编号与参考文献列表。\n');
}
