import { encodeLogo, type EncodedLogo } from "./logo";
import { encode106d } from "./logo106d";

export type LogoEncodeRequest = {
  id: number;
  pixels: Uint8ClampedArray;
  monochrome: boolean;
  solid: boolean;
};

export type LogoEncodeReply =
  | { id: number; logo: EncodedLogo }
  | { id: number; error: string };

type WorkerScope = {
  onmessage: ((event: MessageEvent<LogoEncodeRequest>) => void) | null;
  postMessage(message: LogoEncodeReply, transfer?: Transferable[]): void;
};

const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  const { id, pixels, monochrome, solid } = event.data;
  try {
    const logo = monochrome ? encode106d(pixels) : encodeLogo(pixels, solid);
    scope.postMessage({ id, logo }, [logo.words.buffer, logo.rgba.buffer]);
  } catch (error) {
    scope.postMessage({
      id,
      error: error instanceof Error ? error.message : "无法生成预览。",
    });
  }
};
