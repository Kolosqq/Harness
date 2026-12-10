import { randomInt } from 'node:crypto';

export const COMFYUI_OUTPUT = '7';

const node = (class_type, inputs) => ({ class_type, inputs });

// FLUX.2 templates from Comfy-Org/workflow_templates. Dev uses the same graph
// with the pinned GGUF loaders. Each reference contributes its own VAE latent.
export function comfyWorkflow({ model, assets, prompt, images = [], width, height }) {
  const dev = model === 'dev';
  const graph = {
    1: node(dev ? 'UnetLoaderGGUF' : 'UNETLoader', {
      unet_name: assets.diffusion.name, ...(!dev && { weight_dtype: 'default' }),
    }),
    2: node('CLIPTextEncode', { text: prompt, clip: ['3', 0] }),
    3: node(dev ? 'CLIPLoaderGGUF' : 'CLIPLoader', {
      clip_name: assets.textEncoder.name, type: 'flux2', ...(!dev && { device: 'default' }),
    }),
    4: node('VAELoader', { vae_name: assets.vae.name }),
    5: node(dev ? 'FluxGuidance' : 'ConditioningZeroOut', {
      conditioning: ['2', 0], ...(dev && { guidance: 4 }),
    }),
    6: node('VAEDecode', { samples: ['8', 0], vae: ['4', 0] }),
    [COMFYUI_OUTPUT]: node('PreviewImage', { images: ['6', 0] }),
    8: node('SamplerCustomAdvanced', {
      noise: ['9', 0], guider: ['14', 0], sampler: ['10', 0], sigmas: ['11', 0], latent_image: ['12', 0],
    }),
    9: node('RandomNoise', { noise_seed: randomInt(2 ** 40) }),
    10: node('KSamplerSelect', { sampler_name: 'euler' }),
  };
  let positive = [dev ? '5' : '2', 0];
  let negative = ['5', 0];
  let dimensions = { width: width ?? 1024, height: height ?? 1024 };

  for (const [index, image] of images.entries()) {
    const load = `reference-${index}-image`;
    const scale = `reference-${index}-scaled`;
    const encode = `reference-${index}-latent`;
    const positiveNode = `reference-${index}-positive`;
    graph[load] = node('LoadImage', { image });
    graph[scale] = node('ImageScaleToTotalPixels', {
      image: [load, 0], upscale_method: 'lanczos', megapixels: 1, resolution_steps: 16,
    });
    graph[encode] = node('VAEEncode', { pixels: [scale, 0], vae: ['4', 0] });
    graph[positiveNode] = node('ReferenceLatent', { conditioning: positive, latent: [encode, 0] });
    positive = [positiveNode, 0];
    if (!dev) {
      const negativeNode = `reference-${index}-negative`;
      graph[negativeNode] = node('ReferenceLatent', { conditioning: negative, latent: [encode, 0] });
      negative = [negativeNode, 0];
    }
    if (index === 0 && width === undefined) {
      graph[13] = node('GetImageSize', { image: [scale, 0] });
      dimensions = { width: ['13', 0], height: ['13', 1] };
    }
  }

  graph[11] = node('Flux2Scheduler', { steps: dev ? 20 : 4, ...dimensions });
  graph[12] = node('EmptyFlux2LatentImage', { ...dimensions, batch_size: 1 });
  graph[14] = dev
    ? node('BasicGuider', { model: ['1', 0], conditioning: positive })
    : node('CFGGuider', { model: ['1', 0], positive, negative, cfg: 1 });
  return graph;
}
