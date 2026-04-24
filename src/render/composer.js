import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { RGBShiftShader } from 'three/addons/shaders/RGBShiftShader.js';
import { FilmPass } from 'three/addons/postprocessing/FilmPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import { CONFIG } from '../config.js';

/**
 * Build a full post-processing composer pipeline on top of a renderer+scene+camera.
 *
 * Pipeline order:
 *   RenderPass → UnrealBloomPass → RGBShiftShader → FilmPass → OutputPass
 *
 * Each effect is toggleable via `settings.{bloom,rgbshift,film}`. The composer
 * inherits the renderer's pixel ratio so post-fx run at the same DPR as scene
 * rendering (which matters for bloom radius and film grain frequency).
 *
 * @param {THREE.WebGLRenderer} renderer
 * @param {THREE.Scene} scene
 * @param {THREE.Camera} camera
 * @param {{bloom:boolean, rgbshift:boolean, film:boolean}} settings
 * @returns {{
 *   composer: EffectComposer,
 *   bloomPass: UnrealBloomPass,
 *   rgbPass: ShaderPass,
 *   filmPass: FilmPass,
 *   renderPass: RenderPass,
 * }}
 */
export function buildComposer(renderer, scene, camera, settings) {
    const size = renderer.getSize(new THREE.Vector2());
    const composer = new EffectComposer(renderer);
    composer.setPixelRatio(renderer.getPixelRatio());
    composer.setSize(size.x, size.y);

    const renderPass = new RenderPass(scene, camera);
    composer.addPass(renderPass);

    const bloomPass = new UnrealBloomPass(
        new THREE.Vector2(size.x, size.y),
        CONFIG.postFx.bloomStrength,
        CONFIG.postFx.bloomRadius,
        CONFIG.postFx.bloomThreshold,
    );
    bloomPass.enabled = !!settings.bloom;
    composer.addPass(bloomPass);

    const rgbPass = new ShaderPass(RGBShiftShader);
    rgbPass.uniforms['amount'].value = CONFIG.postFx.rgbShiftAmount;
    rgbPass.enabled = !!settings.rgbshift;
    composer.addPass(rgbPass);

    // FilmPass signature differs across Three versions; handle both.
    let filmPass;
    try {
        filmPass = new FilmPass(CONFIG.postFx.filmIntensity, false);
    } catch (_) {
        filmPass = new FilmPass(CONFIG.postFx.filmIntensity, 0.025, 648, false);
    }
    filmPass.enabled = !!settings.film;
    composer.addPass(filmPass);

    composer.addPass(new OutputPass());

    return { composer, bloomPass, rgbPass, filmPass, renderPass };
}
