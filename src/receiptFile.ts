const types = {
  'image/png': { extension: 'png', signature: [137, 80, 78, 71, 13, 10, 26, 10] },
  'image/jpeg': { extension: 'jpg', signature: [255, 216, 255] },
  'application/pdf': { extension: 'pdf', signature: [37, 80, 68, 70, 45] },
};
const maxBytes = 5 * 1024 * 1024;

export async function validateReceipt(file: Blob, path?: string) {
  const contentType = file.type as keyof typeof types;
  const format = Object.hasOwn(types, contentType) ? types[contentType] : undefined;
  if (!format || file.size > maxBytes || (path && !path.toLowerCase().endsWith('.' + format.extension))) {
    throw new Error('Formato de comprovante inválido.');
  }
  const prefix = new Uint8Array(await file.slice(0, format.signature.length).arrayBuffer());
  if (!format.signature.every((byte, index) => prefix[index] === byte)) {
    throw new Error('Formato de comprovante inválido.');
  }
  return { extension: format.extension, contentType };
}
