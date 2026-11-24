/**
 * Contact shadow pass (orthographic top-down blur + ground fade plane).
 */
import * as THREE from 'three';
import { HorizontalBlurShader } from 'three/examples/jsm/shaders/HorizontalBlurShader.js';
import { VerticalBlurShader } from 'three/examples/jsm/shaders/VerticalBlurShader.js';

export function createShadow(sc, rd, { opacity = 0.58 } = {}) {
  const N = 512, rt = new THREE.WebGLRenderTarget(N, N), rtBlur = new THREE.WebGLRenderTarget(N, N);
  rt.texture.generateMipmaps = rtBlur.texture.generateMipmaps = false;
  const group = new THREE.Group();
  sc.add(group);
  const plane = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1).rotateX(Math.PI / 2),
    new THREE.MeshBasicMaterial({ map: rt.texture, transparent: true, opacity, depthWrite: false }),
  );
  plane.renderOrder = 1;
  plane.scale.y = -1;
  group.add(plane);
  const blurPlane = new THREE.Mesh(plane.geometry);
  blurPlane.visible = false;
  group.add(blurPlane);
  const cam = new THREE.OrthographicCamera(-0.5, 0.5, 0.5, -0.5, 0, 1);
  cam.rotation.x = Math.PI / 2;
  group.add(cam);
  const depth = new THREE.MeshDepthMaterial();
  depth.depthTest = depth.depthWrite = false;
  depth.onBeforeCompile = (sh) => {
    sh.fragmentShader = sh.fragmentShader.replace(
      'gl_FragColor = vec4( vec3( 1.0 - fragCoordZ ), opacity );',
      'gl_FragColor = vec4( vec3( 0.0 ), ( 1.0 - fragCoordZ ) * 1.15 );',
    );
  };
  const hBlur = new THREE.ShaderMaterial(HorizontalBlurShader);
  const vBlur = new THREE.ShaderMaterial(VerticalBlurShader);
  hBlur.depthTest = vBlur.depthTest = false;
  const blur = (amount) => {
    blurPlane.visible = true;
    blurPlane.material = hBlur;
    hBlur.uniforms.tDiffuse.value = rt.texture;
    hBlur.uniforms.h.value = amount / 256;
    rd.setRenderTarget(rtBlur);
    rd.render(blurPlane, cam);
    blurPlane.material = vBlur;
    vBlur.uniforms.tDiffuse.value = rtBlur.texture;
    vBlur.uniforms.v.value = amount / 256;
    rd.setRenderTarget(rt);
    rd.render(blurPlane, cam);
    blurPlane.visible = false;
  };
  return {
    group,
    fit(w, d, h) {
      plane.geometry.dispose();
      plane.geometry = blurPlane.geometry = new THREE.PlaneGeometry(w, d).rotateX(Math.PI / 2);
      Object.assign(cam, { left: -w / 2, right: w / 2, top: d / 2, bottom: -d / 2, near: 0, far: h });
      cam.updateProjectionMatrix();
    },
    render() {
      group.visible = false;
      sc.overrideMaterial = depth;
      rd.setRenderTarget(rt);
      rd.clear();
      rd.render(sc, cam);
      sc.overrideMaterial = null;
      group.visible = true;
      blur(2.8);
      blur(1.2);
      rd.setRenderTarget(null);
    },
  };
}
