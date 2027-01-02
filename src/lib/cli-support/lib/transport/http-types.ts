export type ResponseLike = {
  ok: boolean;
  status: number;
  body?: ReadableStream<Uint8Array> | null;
  headers: {
    get(name: string): string | null;
  };
  text(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<ResponseLike>;
