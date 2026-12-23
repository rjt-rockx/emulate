import { unsupported } from "./unsupported";

export function createSocket(): never {
  throw unsupported("dgram.createSocket");
}

export default { createSocket };
