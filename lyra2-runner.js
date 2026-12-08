export async function loadLyra2(wasmUrl = "./module.wasm") {
  const imports = {
    env: {
      emscripten_notify_memory_growth: (newSize) => {
        console.log("[WASM] memory growth:", newSize);
      }
    }
  };

  let wasmBytes;
  if (typeof window === "undefined") {
    const fs = await import("fs/promises");
    wasmBytes = await fs.readFile(new URL(wasmUrl, import.meta.url));
  } else {
    const res = await fetch(wasmUrl);
    wasmBytes = await res.arrayBuffer();
  }

  const { instance } = await WebAssembly.instantiate(wasmBytes, imports);
  const exp = instance.exports;

  function writeBytes(uint8Array) {
    const ptr = exp.malloc(uint8Array.length);
    if (!ptr) throw new Error("malloc a retourné 0");
    new Uint8Array(exp.memory.buffer, ptr, uint8Array.length).set(uint8Array);
    return ptr;
  }

  function readBytes(ptr, length) {
    return new Uint8Array(exp.memory.buffer, ptr, length).slice();
  }

  function freePtr(ptr) {
    if (ptr && typeof exp.free === "function") {
      exp.free(ptr);
    }
  }

  function runHash(inputBytes, outLength = 32, arg4BigInt = 0n) {
    console.log("[1] create ctx...");
    const ctxPtr = exp.wasm_lyra2_create();
    console.log("[2] ctxPtr =", ctxPtr, "| alloc in/out...");
    const inPtr = writeBytes(inputBytes);
    const outPtr = exp.malloc(outLength);

    try {
      console.log("[3] calling wasm_lyra2_hash...");
      const status = exp.wasm_lyra2_hash(
        ctxPtr,
        inPtr,
        inputBytes.length,
        BigInt(arg4BigInt),
        outPtr,
        outLength
      );
      console.log("[4] done! status =", status);
      return { status, digest: readBytes(outPtr, outLength) };
    } finally {
      freePtr(inPtr);
      freePtr(outPtr);
      exp.wasm_lyra2_destroy(ctxPtr);
    }
  }

  return { exports: exp, runHash, writeBytes, readBytes, freePtr };
}
