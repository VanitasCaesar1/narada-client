// The codec boundary (see the design, "Codec boundary"): every message body leaves through `encode`
// in the outbox and enters through `decode` in the live queries. The store keeps what the server
// sent. Both methods are async so that encryption fits.

export interface CodecContext {
  roomId: string;
  /** The Narada user id of the sender; "" before the first ticket reply has recorded it. */
  senderId: string;
  /** Known for an edit of a sent message, not for a send. */
  messageId?: string;
}

export interface Codec {
  encode(text: string, ctx: CodecContext): Promise<string>;
  decode(body: string, ctx: CodecContext): Promise<string>;
}

/** The default: the text goes to the server as it is. */
export const identityCodec: Codec = {
  encode: (text) => Promise.resolve(text),
  decode: (body) => Promise.resolve(body),
};
