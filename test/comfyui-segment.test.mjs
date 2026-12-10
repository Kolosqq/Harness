import assert from 'node:assert/strict';
import test from 'node:test';
import { COMFYUI_SEGMENT_ASSET, COMFYUI_SEGMENT_OUTPUT, comfySegmentWorkflow } from '../lib/comfyui-segment.mjs';

test('SAM 3 encodes the requested subjects and previews the union as a single image', () => {
  const image = 'source.png';
  const subject = 'guitar:2, hand:2';
  const workflow = comfySegmentWorkflow({ image, subject });

  assert.deepEqual(workflow.source, { class_type: 'LoadImage', inputs: { image } });
  assert.deepEqual(workflow.checkpoint, {
    class_type: 'CheckpointLoaderSimple',
    inputs: { ckpt_name: COMFYUI_SEGMENT_ASSET.name },
  });
  assert.deepEqual(workflow.subject, {
    class_type: 'CLIPTextEncode',
    inputs: { clip: ['checkpoint', 1], text: subject },
  });
  assert.deepEqual(workflow.detect, {
    class_type: 'SAM3_Detect',
    inputs: {
      model: ['checkpoint', 0],
      image: ['source', 0],
      conditioning: ['subject', 0],
      threshold: 0.65,
      refine_iterations: 2,
      individual_masks: false,
    },
  });
  assert.deepEqual(workflow.maskImage, { class_type: 'MaskToImage', inputs: { mask: ['detect', 0] } });
  assert.deepEqual(workflow[COMFYUI_SEGMENT_OUTPUT], { class_type: 'PreviewImage', inputs: { images: ['maskImage', 0] } });
});
