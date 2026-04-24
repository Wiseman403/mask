/**
 * Three.js-specific helpers: safe disposal + conditional shader precision header.
 */

/**
 * Conditional GLSL fragment shader precision header.
 * Mobile GPUs without `GL_FRAGMENT_PRECISION_HIGH` fall back to mediump rather
 * than silently losing precision on critical shaders (voronoi, fresnel, etc.).
 */
export const FRAG_PRECISION_HEADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
`;

/**
 * Recursive dispose of a THREE object tree.
 *   - Skips geometry dispose when `mesh.userData.__sharedGeometry === true`
 *     (mask meshes borrow MindAR's live face geometry and must not free it).
 *   - Materials are always disposed; deduped via a Set so shared materials
 *     are disposed exactly once per tree.
 *   - Textures on material props AND ShaderMaterial uniforms are released.
 *   - InstancedMesh instance buffers are released explicitly.
 *
 * @param {import('three').Object3D | null} obj
 */
export function disposeTree(obj) {
    if (!obj) return;
    const seenMat = new Set();
    const seenGeo = new Set();
    obj.traverse(node => {
        if (node.geometry && !node.userData.__sharedGeometry && !seenGeo.has(node.geometry)) {
            seenGeo.add(node.geometry);
            try { node.geometry.dispose(); } catch (_) { }
        }
        if (node.isInstancedMesh) {
            try { node.instanceMatrix?.dispose?.(); } catch (_) { }
            try { node.instanceColor?.dispose?.(); } catch (_) { }
        }
        if (node.material) {
            const mats = Array.isArray(node.material) ? node.material : [node.material];
            mats.forEach(m => {
                if (!m || seenMat.has(m)) return;
                seenMat.add(m);
                for (const k in m) {
                    const v = m[k];
                    if (v && v.isTexture) { try { v.dispose(); } catch (_) { } }
                }
                if (m.uniforms) {
                    for (const uk in m.uniforms) {
                        const uv = m.uniforms[uk] && m.uniforms[uk].value;
                        if (uv && uv.isTexture) { try { uv.dispose(); } catch (_) { } }
                    }
                }
                try { m.dispose(); } catch (_) { }
            });
        }
    });
    if (obj.parent) obj.parent.remove(obj);
}

/**
 * Mark every mesh/line/points under `root` as sharing an externally-owned
 * geometry so our cleanup loop leaves that geometry alone.
 */
export function markSharedGeometry(root) {
    if (!root) return;
    root.traverse(n => {
        if (n.isMesh || n.isLine || n.isLineSegments || n.isPoints) {
            n.userData.__sharedGeometry = true;
        }
    });
}
