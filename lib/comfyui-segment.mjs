export const COMFYUI_SEGMENT_MODEL = 'sam3';
export const COMFYUI_SEGMENT_OUTPUT = 'result';

const repository = 'Comfy-Org/sam3.1';
const revision = '7bb8374780a725b4353ed31f3a9395c9742b5621';
const directory = 'checkpoints';
const name = 'sam3.1_multiplex_fp16.safetensors';

export const COMFYUI_SEGMENT_ASSET = Object.freeze({
  name,
  directory,
  size: 1745546848,
  sha256: '9ba99c92703c2e8b4f47de2d34a539bb8e18923049e238b780d70dbe6368eb03',
  repository,
  revision,
  url: `https://huggingface.co/${repository}/resolve/${revision}/${directory}/${name}`,
  gated: false,
});

export function comfySegmentWorkflow({ image, subject, asset = COMFYUI_SEGMENT_ASSET }) {
  return {
    checkpoint: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: asset.name } },
    subject: { class_type: 'CLIPTextEncode', inputs: { clip: ['checkpoint', 1], text: subject } },
    source: { class_type: 'LoadImage', inputs: { image } },
    detect: {
      class_type: 'SAM3_Detect',
      inputs: {
        model: ['checkpoint', 0],
        image: ['source', 0],
        conditioning: ['subject', 0],
        // SAM3_Detect filters raw object scores without the model's presence score.
        threshold: 0.65,
        refine_iterations: 2,
        individual_masks: false,
      },
    },
    maskImage: { class_type: 'MaskToImage', inputs: { mask: ['detect', 0] } },
    [COMFYUI_SEGMENT_OUTPUT]: { class_type: 'PreviewImage', inputs: { images: ['maskImage', 0] } },
  };
}
