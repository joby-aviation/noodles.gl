import type { DefaultProps, Layer, LayerContext } from '@deck.gl/core'
import { LayerExtension, project } from '@deck.gl/core'
import type { ShaderModule, ShaderPlugin } from '@luma.gl/shaders'

export type Mask3DExtensionProps = {
  // [lng, lat, altitude in meters] in geospatial views, world units otherwise
  targetPosition?: [number, number, number]
  // Radius of the visible sphere, in meters (geospatial) or world units
  innerRadius?: number
  // Width of the fade-to-white band beyond innerRadius, in the same units
  fadeRange?: number
}

type UniformProps = {
  targetPosition: [number, number, number]
  innerRadius: number
  fadeRange: number
}

// All values are in deck.gl common space so every sublayer shares one frame,
// regardless of its coordinateSystem, coordinateOrigin or modelMatrix
const mask3DUniforms: ShaderModule<UniformProps> = {
  name: 'mask3D',
  dependencies: [project],
  source: `
    struct Mask3DUniforms {
      targetPosition: vec3<f32>,
      innerRadius: f32,
      fadeRange: f32,
    };
    @group(2) @binding(auto) var<uniform> mask3D: Mask3DUniforms;
  `,
  vs: `
    uniform mask3DUniforms {
      vec3 targetPosition;
      float innerRadius;
      float fadeRange;
    } mask3D;
  `,
  fs: `
    uniform mask3DUniforms {
      vec3 targetPosition;
      float innerRadius;
      float fadeRange;
    } mask3D;
  `,
  uniformTypes: {
    targetPosition: 'vec3<f32>',
    innerRadius: 'f32',
    fadeRange: 'f32',
  },
}

const mask3DPlugin: ShaderPlugin = {
  name: 'mask-3d',
  module: mask3DUniforms,
  interStageVariables: { mask3D_commonPosition: { type: 'vec3<f32>' } },
  injections: {
    'glsl:vs:DECKGL_FILTER_GL_POSITION': 'mask3D_commonPosition = geometry.position.xyz;',
    'glsl:fs:DECKGL_FILTER_COLOR': `
      float distanceToTarget = distance(mask3D_commonPosition, mask3D.targetPosition);

      // Discard fragments fully outside the highlight (beyond fade range)
      if (distanceToTarget > mask3D.innerRadius + 0.75 * mask3D.fadeRange) {
        discard;
      }

      // Fade to white between innerRadius and innerRadius + fadeRange
      float fade = mask3D.fadeRange > 0.0
        ? smoothstep(mask3D.innerRadius, mask3D.innerRadius + mask3D.fadeRange, distanceToTarget)
        : 0.0;
      color = vec4(mix(color.rgb, vec3(1.0), fade), color.a);
    `,
    'wgsl:vs:DECKGL_FILTER_GL_POSITION': 'mask3D_commonPosition = geometry.position.xyz;',
    'wgsl:fs:DECKGL_FILTER_COLOR': `
      let distanceToTarget = distance(mask3D_commonPosition, mask3D.targetPosition);
      if (distanceToTarget > mask3D.innerRadius + 0.75 * mask3D.fadeRange) {
        discard;
      }
      var fade = 0.0;
      if (mask3D.fadeRange > 0.0) {
        fade = smoothstep(mask3D.innerRadius, mask3D.innerRadius + mask3D.fadeRange, distanceToTarget);
      }
      *color = vec4<f32>(mix((*color).rgb, vec3<f32>(1.0), fade), (*color).a);
    `,
  },
}

const defaultProps: DefaultProps<Mask3DExtensionProps> = {
  targetPosition: { type: 'array', value: [0, 0, 0], compare: true },
  innerRadius: 1000,
  fadeRange: 7,
}

// Forked from https://github.com/grahambates-code/3d_tiles_mask
export class Mask3DExtension extends LayerExtension {
  static extensionName = 'Mask3DExtension'
  // Listing the props here lets CompositeLayers (e.g. Tile3DLayer) forward them to sublayers
  static defaultProps = defaultProps

  getShaders() {
    return { plugins: [mask3DPlugin] }
  }

  // Project the target into common space each frame, since the common-space
  // offset origin moves with the viewport
  draw(this: Layer<Mask3DExtensionProps>, _params: unknown, _extension: this) {
    const {
      targetPosition = [0, 0, 0],
      innerRadius = defaultProps.innerRadius as number,
      fadeRange = defaultProps.fadeRange as number,
    } = this.props
    const viewport = (this.internalState?.viewport ||
      this.context.viewport) as LayerContext['viewport']

    // The shader's common positions are relative to an origin that depends on the layer's own
    // coordinates (Tile3DLayer sets those per tile). Any point projected with and without the
    // origin gives it, and the target is measured from there.
    const absolute = this.projectPosition([0, 0, 0], { autoOffset: false })
    const relative = this.projectPosition([0, 0, 0])
    const commonTarget = viewport
      .projectPosition(targetPosition)
      .map((v, i) => v - (absolute[i] - relative[i])) as [number, number, number]
    const [unitsPerMeter] = viewport.getDistanceScales(targetPosition).unitsPerMeter

    this.setShaderModuleProps({
      mask3D: {
        targetPosition: commonTarget,
        innerRadius: innerRadius * unitsPerMeter,
        fadeRange: fadeRange * unitsPerMeter,
      },
    })
  }
}
