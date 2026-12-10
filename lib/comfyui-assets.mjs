export const COMFYUI_RELEASE = 'v0.47.0';
export const DEFAULT_COMFYUI_MODEL = 'klein';

function hfAsset(repository, revision, path, directory, size, sha256, gated = false) {
  return Object.freeze({
    name: path.split('/').at(-1), directory, size, sha256, repository, revision,
    url: `https://huggingface.co/${repository}/resolve/${revision}/${path}`, gated,
  });
}

export const COMFYUI_MODELS = Object.freeze({
  klein: Object.freeze({
    label: 'FLUX.2 Klein 9B FP8',
    diffusion: hfAsset('black-forest-labs/FLUX.2-klein-9b-fp8', '4d7225e69b516f7dc74779d1f6602abbe6ab4647',
      'flux-2-klein-9b-fp8.safetensors', 'diffusion_models', 9433061528,
      '865ba09f5b4c3cbd3468a4bd3acb9fcb2f8740c54317482f0bcd4ed1d3655cee', true),
    textEncoder: hfAsset('Comfy-Org/Flux-2-Klein-9B', '1138ce884c8e977cdacacbe779784fec4426bb3f',
      'split_files/text_encoders/qwen_3_8b_fp8mixed.safetensors', 'text_encoders', 8664848742,
      'abad16806e0cbabc54e0325d6565847443fe396d5f0be38bb3cd3fe75a1201d6'),
    vae: hfAsset('black-forest-labs/FLUX.2-small-decoder', 'a3efc24f613ef42d9428af62fdbd6f5fd8856c4a',
      'full_encoder_small_decoder.safetensors', 'vae', 249519092,
      'ea4273f02d1fafbf8e1d1c2cf6018ed8748652eb0bf34f2dd91171f16f15ab62'),
  }),
  dev: Object.freeze({
    label: 'FLUX.2 Dev Q4_K_M',
    diffusion: hfAsset('city96/FLUX.2-dev-gguf', 'ade5d688ddab0d9cf4a5b01bf4321e01c115020d',
      'flux2-dev-Q4_K_M.gguf', 'diffusion_models', 20082414560,
      'fca680c7b221a713b5cf7db6cf6b33474875320ee61f4c585bc33fe391dab9a6'),
    textEncoder: hfAsset('unsloth/Mistral-Small-3.2-24B-Instruct-2506-GGUF', 'b750ec2299225e492f1bd27cab88a0a595fa848f',
      'Mistral-Small-3.2-24B-Instruct-2506-Q4_K_M.gguf', 'text_encoders', 14333922848,
      'a3cc56310807ed0d145eaf9f018ccda9ae7ad8edb41ec870aa2454b0d4700b3c'),
    vae: hfAsset('Comfy-Org/flux2-dev', '9630c1b4b6e690497ae0c19bb6b1b35d4ebedcb7',
      'split_files/vae/flux2-vae.safetensors', 'vae', 336213556,
      'd64f3a68e1cc4f9f4e29b6e0da38a0204fe9a49f2d4053f0ec1fa1ca02f9c4b5'),
  }),
});

export const COMFYUI_ASSETS = Object.freeze({
  runtime: Object.freeze({
    name: 'ComfyUI_windows_portable_nvidia.7z',
    url: `https://github.com/Comfy-Org/ComfyUI/releases/download/${COMFYUI_RELEASE}/ComfyUI_windows_portable_nvidia.7z`,
    size: 2107960067,
    sha256: '8ab3f3f22161689436befe60fcc127a306577ab4eec3b524d0ef6ecd1aed8153',
  }),
  models: COMFYUI_MODELS,
  gguf: Object.freeze({
    nodes: Object.freeze({
      name: 'ComfyUI-GGUF-6ea2651e7df66d7585f6ffee804b20e92fb38b8a.zip',
      url: 'https://codeload.github.com/city96/ComfyUI-GGUF/zip/6ea2651e7df66d7585f6ffee804b20e92fb38b8a',
      size: 38051,
      sha256: 'aad273a0b774684285b4496f6edff7e2293bd29d71ef89926d6861bfdf4947ac',
    }),
    wheel: Object.freeze({
      name: 'gguf-0.19.0-py3-none-any.whl',
      url: 'https://files.pythonhosted.org/packages/b3/bb/d71d6da82763528c2c2ed6b59a9d6142c6595545a4c448e2085d155e88c2/gguf-0.19.0-py3-none-any.whl',
      size: 118475,
      sha256: '70bcd10edfe697fb2dad6e40af2234b9d8ece9a41a99761405121ebda1c3c1cd',
    }),
  }),
});
