declare module "obj2gltf" {
  interface Obj2GltfOptions {
    binary?: boolean;
  }

  export default function obj2gltf(
    input: string,
    options?: Obj2GltfOptions
  ): Promise<Buffer | Uint8Array | ArrayBuffer | string>;
}
