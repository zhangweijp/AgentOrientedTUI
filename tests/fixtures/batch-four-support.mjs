export const INPUT = 23_000;
export const OUTPUT = 750;
export const A_NOTE = 'Check A <later> & keep the original note.';

export function wireCost(wire, limit = INPUT, serialized = JSON.stringify(wire)) {
    const inputBytes = Buffer.byteLength(serialized, 'utf8');
    const safety = Math.max(256, Math.ceil(inputBytes * 0.05)) + 8 * (wire.messages.length + wire.tools.length);
    return { method: 'utf8-bytes', inputBytes, safety, estimated: inputBytes + safety, inputLimit: limit, outputReserved: OUTPUT };
}
