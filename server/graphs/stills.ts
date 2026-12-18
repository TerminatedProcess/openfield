/**
 * Stills graph builders — two models, each with a DRAFT and QUALITY mode.
 *
 *  qwen  — Qwen-Image fp8. DRAFT = Lightning 8-step LoRA (fast, softer);
 *          QUALITY = no LoRA, 50 steps, CFG 2.5 (the model's real output).
 *          QUALITY is also the only mode where `negative` does anything, since
 *          a negative prompt needs CFG > 1 to have any effect.
 *  flux2 — FLUX.2 dev fp8mixed, the open-weights photorealism lead.
 *          DRAFT = Turbo LoRA @ 8 steps; QUALITY = 20 steps, FluxGuidance 4.
 *          Graph shape from the official image_flux2_fp8 template.
 *          Reference images (cast pictures or your own) go in as
 *          ReferenceLatents, the FLUX.2 multi-reference recipe: identity and
 *          wardrobe carry over while the frame, light and skin stay photographic.
 *
 *  qwen  on a Qwen-Image 2.1 file (isQwen21) — the 2.1 graph from the official
 *          image_qwen_image_2_1_t2i template: Qwen3-VL encoder through
 *          TextEncodeQwenImage21, the 2.1 VAE, QwenImage21Cache. QUALITY = 40
 *          steps CFG 1 (2.5 with a negative); DRAFT = the 2.1 Turbo LoRA on the
 *          Turbo template's 8 sigmas. A Turbo model always runs those 8 sigmas.
 *
 * Your own LoRAs chain after the model (and after the draft distill).
 */

import { textEncoder } from './encoders.js';

/**
 * Qwen-Image 2.1 files: a different model (Qwen3-VL encoder, its own VAE and
 * graph) that shares the "Qwen model" chip. Told apart by name, plus any names
 * listed (comma-separated) in OPENFIELD_QWEN21_MODELS for files named otherwise.
 */
export const QWEN21_MODELS_ENV = 'OPENFIELD_QWEN21_MODELS';
export function isQwen21(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (/qwen[-_ ]?image[-_ ]?2[._-]1(?!\d)|qwen[-_]?21[-_]/i.test(name)) return true;
  return (env[QWEN21_MODELS_ENV] ?? '').split(',').map((x) => x.trim()).filter(Boolean).includes(name);
}
export const QWEN21_VAE = 'qwen_image_2.1_vae_bf16.safetensors';
/** The 2.1 Turbo distill as a LoRA on the base model: Draft on 2.1. */
export const QWEN21_TURBO_LORA = 'qwen_image_2.1_turbo_lora_avg_rank_178_bf16.safetensors';
/** The 8 sigmas of the official image_qwen_image_2_1_turbo_t2i template. */
const QWEN21_TURBO_SIGMAS = '1.0, 0.978453, 0.95418, 0.926626, 0.89508, 0.845148, 0.704534, 0.414568, 0';

/** The Qwen-Image diffusion model the qwen bundle ships. */
export const QWEN_IMAGE_STOCK = 'qwen_image_fp8_e4m3fn.safetensors';
/**
 * The default Qwen-Image diffusion model when a take names none: another file in
 * models/diffusion_models/ (a fine-tune, another quantization), named as
 * ComfyUI lists it. Checked for, never downloaded.
 */
export const QWEN_IMAGE_ENV = 'OPENFIELD_QWEN_IMAGE_MODEL';

/** The configured Qwen-Image model, or '' when the stock one is in use. */
export function qwenImageOverride(env: NodeJS.ProcessEnv = process.env): string {
  return (env[QWEN_IMAGE_ENV] ?? '').trim();
}

/** The Qwen-Image model a take runs when it names none. */
export function qwenImageDefault(env: NodeJS.ProcessEnv = process.env): string {
  return qwenImageOverride(env) || QWEN_IMAGE_STOCK;
}

/**
 * How a Qwen-Image file loads, from its name: .gguf through ComfyUI-GGUF,
 * Nunchaku (SVDQuant) through ComfyUI-nunchaku, anything else through UNETLoader.
 * Nunchaku's loader lists every diffusion model, so the name is the only signal.
 */
export type QwenLoader = 'unet' | 'gguf' | 'nunchaku';
export function qwenLoaderFor(name: string): QwenLoader {
  if (/\.gguf$/i.test(name)) return 'gguf';
  if (/nunchaku|svdq/i.test(name)) return 'nunchaku';
  return 'unet';
}

/** Node classes each loader needs; LoRAs on a Nunchaku model need ComfyUI-QwenImageLoraLoader too. */
export const QWEN_LOADER_NODE: Record<QwenLoader, string> = {
  unet: 'UNETLoader', gguf: 'UnetLoaderGGUF', nunchaku: 'NunchakuQwenImageDiTLoader',
};
export const NUNCHAKU_LORA_NODE = 'NunchakuQwenImageLoraStackV3';

function qwenImageLoader(name: string): Record<string, unknown> {
  switch (qwenLoaderFor(name)) {
    case 'gguf': return { class_type: 'UnetLoaderGGUF', inputs: { unet_name: name } };
    // cpu_offload auto: on below 15 GB of VRAM.
    case 'nunchaku': return { class_type: 'NunchakuQwenImageDiTLoader', inputs: { model_name: name, cpu_offload: 'auto', num_blocks_on_gpu: 1, use_pin_memory: 'disable' } };
    default: return { class_type: 'UNETLoader', inputs: { unet_name: name, weight_dtype: 'default' } };
  }
}

export interface StillsParams {
  model: 'qwen' | 'flux2';
  quality: 'draft' | 'quality';
  prompt: string;
  width: number;
  height: number;
  seed: number;
  /**
   * Things to keep OUT of the image. This is the only place exclusions work:
   * Qwen draws whatever you negate in the POSITIVE prompt ("no rope" renders a
   * rope), because the encoder embeds the noun and the sampler renders it. Only
   * effective in QUALITY mode, which runs CFG 2.5; DRAFT is CFG 1.0 and ignores
   * the negative entirely.
   */
  negative?: string;
  /** Your own LoRAs (server/loras.ts checked the family), applied in order. */
  loras?: { name: string; strength: number }[];
  /** FLUX.2 only: reference pictures, input tokens, each a ReferenceLatent. */
  refImages?: string[];
  /** Qwen only: the diffusion model, as ComfyUI lists it. Default: qwenImageDefault(). */
  qwenModel?: string;
}

/** Chain LoraLoaderModelOnly nodes after `from`; returns the last model output. */
function chainLoras(g: Record<string, unknown>, from: [string, number], loras: StillsParams['loras']): [string, number] {
  let model = from;
  (loras ?? []).forEach((l, i) => {
    g[`ulora${i}`] = { class_type: 'LoraLoaderModelOnly', inputs: { model, lora_name: l.name, strength_model: l.strength } };
    model = [`ulora${i}`, 0];
  });
  return model;
}

const QWEN_LIGHTNING = 'Qwen-Image-Lightning-8steps-V1.0.safetensors';

function qwenGraph(p: StillsParams): Record<string, unknown> {
  const draft = p.quality === 'draft';
  const name = p.qwenModel || qwenImageDefault();
  if (isQwen21(name)) return qwen21Graph(p, name);
  const nunchaku = qwenLoaderFor(name) === 'nunchaku';
  const g0: Record<string, unknown> = {};
  // A Nunchaku model takes LoRAs only through one stack node (the draft distill first).
  const stack = [...(draft ? [{ name: QWEN_LIGHTNING, strength: 1 }] : []), ...(p.loras ?? [])];
  const model: [string, number] = nunchaku
    ? (stack.length ? ['lora', 0] : ['u', 0])
    : chainLoras(g0, [draft ? 'lora' : 'u', 0], p.loras);
  const g: Record<string, unknown> = {
    u: qwenImageLoader(name),
    c: { class_type: 'CLIPLoader', inputs: { clip_name: textEncoder('qwen'), type: 'qwen_image', device: 'default' } },
    v: { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
    pos: { class_type: 'CLIPTextEncode', inputs: { clip: ['c', 0], text: p.prompt } },
    neg: { class_type: 'CLIPTextEncode', inputs: { clip: ['c', 0], text: p.negative ?? '' } },
    lat: { class_type: 'EmptySD3LatentImage', inputs: { width: p.width, height: p.height, batch_size: 1 } },
    k: {
      class_type: 'KSampler',
      inputs: {
        model, positive: ['pos', 0], negative: ['neg', 0], latent_image: ['lat', 0],
        seed: p.seed,
        steps: draft ? 8 : 50,
        cfg: draft ? 1.0 : 2.5,
        sampler_name: 'euler', scheduler: 'simple', denoise: 1.0,
      },
    },
    d: { class_type: 'VAEDecode', inputs: { samples: ['k', 0], vae: ['v', 0] } },
    save: { class_type: 'SaveImage', inputs: { images: ['d', 0], filename_prefix: 'OpenField_still' } },
  };
  if (nunchaku && stack.length) {
    const inputs: Record<string, unknown> = { model: ['u', 0], lora_count: stack.length, cpu_offload: 'auto', toggle_all: true };
    stack.forEach((l, i) => Object.assign(inputs, { [`enabled_${i + 1}`]: true, [`lora_name_${i + 1}`]: l.name, [`lora_strength_${i + 1}`]: l.strength }));
    g.lora = { class_type: NUNCHAKU_LORA_NODE, inputs };
  } else if (draft) {
    g.lora = {
      class_type: 'LoraLoaderModelOnly',
      inputs: { model: ['u', 0], lora_name: QWEN_LIGHTNING, strength_model: 1.0 },
    };
  }
  return { ...g, ...g0 };
}

function qwen21Graph(p: StillsParams, name: string): Record<string, unknown> {
  const turboModel = /turbo/i.test(name);
  const turbo = turboModel || p.quality === 'draft';
  const negative = (p.negative ?? '').trim();
  const g0: Record<string, unknown> = {};
  // Draft on the base model adds the Turbo LoRA; a Turbo model has it built in.
  const model = chainLoras(g0, [turbo && !turboModel ? 'tlora' : 'cache', 0], p.loras);
  const g: Record<string, unknown> = {
    u: qwenImageLoader(name),
    cache: { class_type: 'QwenImage21Cache', inputs: { model: ['u', 0], device: 'auto', dtype: 'default' } },
    c: { class_type: 'CLIPLoader', inputs: { clip_name: textEncoder('qwen21'), type: 'qwen_image', device: 'default' } },
    v: { class_type: 'VAELoader', inputs: { vae_name: QWEN21_VAE } },
    enc: { class_type: 'TextEncodeQwenImage21', inputs: { clip: ['c', 0], prompt: p.prompt, negative_prompt: turbo ? '' : negative, resolution: 1024 } },
    lat: { class_type: 'EmptyLatentImage', inputs: { width: p.width, height: p.height, batch_size: 1 } },
    d: { class_type: 'VAEDecode', inputs: { samples: [turbo ? 'sca' : 'k', 0], vae: ['v', 0] } },
    save: { class_type: 'SaveImage', inputs: { images: ['d', 0], filename_prefix: 'OpenField_still' } },
  };
  if (turbo && !turboModel) {
    g.tlora = { class_type: 'LoraLoaderModelOnly', inputs: { model: ['cache', 0], lora_name: QWEN21_TURBO_LORA, strength_model: 1.0 } };
  }
  if (turbo) {
    Object.assign(g, {
      sig: { class_type: 'ManualSigmas', inputs: { sigmas: QWEN21_TURBO_SIGMAS } },
      sampler: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
      noise: { class_type: 'RandomNoise', inputs: { noise_seed: p.seed } },
      guider: { class_type: 'CFGGuider', inputs: { model, positive: ['enc', 0], negative: ['enc', 1], cfg: 1 } },
      sca: { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['noise', 0], guider: ['guider', 0], sampler: ['sampler', 0], sigmas: ['sig', 0], latent_image: ['lat', 0] } },
    });
  } else {
    // The official path is CFG 1; a negative prompt only acts above it.
    g.k = {
      class_type: 'KSampler',
      inputs: {
        model, positive: ['enc', 0], negative: ['enc', 1], latent_image: ['lat', 0],
        seed: p.seed, steps: 40, cfg: negative ? 2.5 : 1,
        sampler_name: 'euler', scheduler: 'simple', denoise: 1.0,
      },
    };
  }
  return { ...g, ...g0 };
}

function flux2Graph(p: StillsParams): Record<string, unknown> {
  const draft = p.quality === 'draft';
  const steps = draft ? 8 : 20;
  const g0: Record<string, unknown> = {};
  const model = chainLoras(g0, [draft ? 'lora' : 'u', 0], p.loras);
  let cond: [string, number] = ['pos', 0];
  (p.refImages ?? []).forEach((image, i) => {
    Object.assign(g0, {
      [`ri${i}`]: { class_type: 'LoadImage', inputs: { image } },
      [`rs${i}`]: { class_type: 'ImageScaleToTotalPixels', inputs: { image: [`ri${i}`, 0], upscale_method: 'lanczos', megapixels: 1.0, resolution_steps: 16 } },
      [`re${i}`]: { class_type: 'VAEEncode', inputs: { pixels: [`rs${i}`, 0], vae: ['v', 0] } },
      [`rl${i}`]: { class_type: 'ReferenceLatent', inputs: { conditioning: cond, latent: [`re${i}`, 0] } },
    });
    cond = [`rl${i}`, 0];
  });
  const g: Record<string, unknown> = {
    u: { class_type: 'UNETLoader', inputs: { unet_name: 'flux2_dev_fp8mixed.safetensors', weight_dtype: 'default' } },
    c: { class_type: 'CLIPLoader', inputs: { clip_name: textEncoder('flux2'), type: 'flux2', device: 'default' } },
    v: { class_type: 'VAELoader', inputs: { vae_name: 'flux2-vae.safetensors' } },
    pos: { class_type: 'CLIPTextEncode', inputs: { clip: ['c', 0], text: p.prompt } },
    fg: { class_type: 'FluxGuidance', inputs: { conditioning: cond, guidance: 4 } },
    guider: { class_type: 'BasicGuider', inputs: { model, conditioning: ['fg', 0] } },
    sched: { class_type: 'Flux2Scheduler', inputs: { steps, width: p.width, height: p.height } },
    sampler: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
    noise: { class_type: 'RandomNoise', inputs: { noise_seed: p.seed } },
    lat: { class_type: 'EmptyFlux2LatentImage', inputs: { width: p.width, height: p.height, batch_size: 1 } },
    sca: {
      class_type: 'SamplerCustomAdvanced',
      inputs: { noise: ['noise', 0], guider: ['guider', 0], sampler: ['sampler', 0], sigmas: ['sched', 0], latent_image: ['lat', 0] },
    },
    d: { class_type: 'VAEDecode', inputs: { samples: ['sca', 0], vae: ['v', 0] } },
    save: { class_type: 'SaveImage', inputs: { images: ['d', 0], filename_prefix: 'OpenField_still' } },
  };
  if (draft) {
    g.lora = {
      class_type: 'LoraLoaderModelOnly',
      inputs: { model: ['u', 0], lora_name: 'Flux2TurboComfyv2.safetensors', strength_model: 1.0 },
    };
  }
  return { ...g, ...g0 };
}

export function buildStillsGraph(p: StillsParams): Record<string, unknown> {
  return p.model === 'flux2' ? flux2Graph(p) : qwenGraph(p);
}
