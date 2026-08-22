function faceNormal(ax, ay, az, bx, by, bz, cx, cy, cz) {
  const ux = bx - ax;
  const uy = by - ay;
  const uz = bz - az;
  const vx = cx - ax;
  const vy = cy - ay;
  const vz = cz - az;
  const nx = (uy * vz) - (uz * vy);
  const ny = (uz * vx) - (ux * vz);
  const nz = (ux * vy) - (uy * vx);
  const length = Math.hypot(nx, ny, nz) || 1;
  return [nx / length, ny / length, nz / length];
}

function parseBinaryStl(buffer, triangleCount) {
  const view = new DataView(buffer);
  const positions = new Float32Array(triangleCount * 9);
  const normals = new Float32Array(triangleCount * 9);
  for (let triangle = 0; triangle < triangleCount; triangle += 1) {
    const offset = 84 + (triangle * 50);
    const base = triangle * 9;
    for (let vertex = 0; vertex < 3; vertex += 1) {
      for (let axis = 0; axis < 3; axis += 1) {
        positions[base + (vertex * 3) + axis] = view.getFloat32(offset + 12 + (vertex * 12) + (axis * 4), true);
      }
    }
    let normal = [
      view.getFloat32(offset, true),
      view.getFloat32(offset + 4, true),
      view.getFloat32(offset + 8, true)
    ];
    if (!normal.every(Number.isFinite) || Math.hypot(...normal) < 1e-8) {
      normal = faceNormal(...positions.slice(base, base + 9));
    }
    for (let vertex = 0; vertex < 3; vertex += 1) normals.set(normal, base + (vertex * 3));
  }
  return { positions, normals };
}

function parseAsciiStl(buffer) {
  const source = new TextDecoder().decode(buffer);
  const values = [];
  const expression = /vertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g;
  for (let match = expression.exec(source); match; match = expression.exec(source)) {
    values.push(Number(match[1]), Number(match[2]), Number(match[3]));
  }
  if (values.length === 0 || values.length % 9 !== 0 || values.some((value) => !Number.isFinite(value))) {
    throw new Error("STL preview contains invalid triangle data");
  }
  const positions = new Float32Array(values);
  const normals = new Float32Array(values.length);
  for (let base = 0; base < values.length; base += 9) {
    const normal = faceNormal(...values.slice(base, base + 9));
    for (let vertex = 0; vertex < 3; vertex += 1) normals.set(normal, base + (vertex * 3));
  }
  return { positions, normals };
}

function parseStl(buffer) {
  if (buffer.byteLength >= 84) {
    const triangleCount = new DataView(buffer).getUint32(80, true);
    if (triangleCount > 0 && 84 + (triangleCount * 50) <= buffer.byteLength) {
      return parseBinaryStl(buffer, triangleCount);
    }
  }
  return parseAsciiStl(buffer);
}

function parseObj(buffer) {
  const source = new TextDecoder().decode(buffer);
  const vertices = [];
  const faces = [];
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const fields = line.split(/\s+/);
    if (fields[0] === "v" && fields.length >= 4) {
      const point = fields.slice(1, 4).map(Number);
      if (point.some((value) => !Number.isFinite(value))) throw new Error("OBJ preview contains an invalid vertex");
      vertices.push(point);
    }
    if (fields[0] === "f") {
      if (fields.length !== 4) throw new Error("OBJ preview currently supports triangular faces only");
      faces.push(fields.slice(1).map((field) => {
        const rawIndex = Number.parseInt(field.split("/")[0], 10);
        if (!Number.isInteger(rawIndex) || rawIndex === 0) throw new Error("OBJ preview contains an invalid face index");
        return rawIndex > 0 ? rawIndex - 1 : vertices.length + rawIndex;
      }));
    }
  }
  if (vertices.length === 0 || faces.length === 0) throw new Error("OBJ preview does not contain triangle geometry");
  const positions = new Float32Array(faces.length * 9);
  const normals = new Float32Array(faces.length * 9);
  faces.forEach((face, faceIndex) => {
    const points = face.map((index) => vertices[index]);
    if (points.some((point) => !point)) throw new Error("OBJ preview references a missing vertex");
    const base = faceIndex * 9;
    positions.set(points.flat(), base);
    const normal = faceNormal(...points.flat());
    for (let vertex = 0; vertex < 3; vertex += 1) normals.set(normal, base + (vertex * 3));
  });
  return { positions, normals };
}

const COMPONENT_ARRAYS = new Map([
  [5121, Uint8Array],
  [5123, Uint16Array],
  [5125, Uint32Array],
  [5126, Float32Array]
]);
const COMPONENT_COUNTS = new Map([["SCALAR", 1], ["VEC2", 2], ["VEC3", 3], ["VEC4", 4]]);

function readAccessor(gltf, binary, accessorIndex) {
  const accessor = gltf.accessors?.[accessorIndex];
  const bufferView = accessor && gltf.bufferViews?.[accessor.bufferView];
  const ArrayType = accessor && COMPONENT_ARRAYS.get(accessor.componentType);
  const components = accessor && COMPONENT_COUNTS.get(accessor.type);
  if (!accessor || !bufferView || !ArrayType || !components || bufferView.byteStride) {
    throw new Error("GLTF preview uses an unsupported accessor layout");
  }
  const byteOffset = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  return new ArrayType(binary, byteOffset, accessor.count * components);
}

function parseGeneratedMesh(gltf, binary) {
  const primitive = gltf.meshes?.flatMap((mesh) => mesh.primitives ?? [])
    .find((candidate) => (candidate.mode ?? 4) === 4 && candidate.attributes?.POSITION !== undefined);
  if (!primitive) throw new Error("GLTF preview does not contain a triangle surface");
  const sourcePositions = readAccessor(gltf, binary, primitive.attributes.POSITION);
  const sourceIndices = primitive.indices === undefined
    ? Uint32Array.from({ length: sourcePositions.length / 3 }, (_, index) => index)
    : readAccessor(gltf, binary, primitive.indices);
  if (sourceIndices.length % 3 !== 0) throw new Error("GLTF preview triangle indices are invalid");
  const positions = new Float32Array(sourceIndices.length * 3);
  const normals = new Float32Array(sourceIndices.length * 3);
  for (let index = 0; index < sourceIndices.length; index += 1) {
    const source = sourceIndices[index] * 3;
    positions.set(sourcePositions.subarray(source, source + 3), index * 3);
  }
  for (let base = 0; base < positions.length; base += 9) {
    const normal = faceNormal(...positions.slice(base, base + 9));
    for (let vertex = 0; vertex < 3; vertex += 1) normals.set(normal, base + (vertex * 3));
  }
  return { positions, normals };
}

function boundsOf(...meshes) {
  const minimum = [Infinity, Infinity, Infinity];
  const maximum = [-Infinity, -Infinity, -Infinity];
  for (const mesh of meshes) {
    for (let index = 0; index < mesh.positions.length; index += 3) {
      for (let axis = 0; axis < 3; axis += 1) {
        minimum[axis] = Math.min(minimum[axis], mesh.positions[index + axis]);
        maximum[axis] = Math.max(maximum[axis], mesh.positions[index + axis]);
      }
    }
  }
  return {
    minimum,
    maximum,
    center: minimum.map((value, axis) => (value + maximum[axis]) / 2),
    extent: maximum.map((value, axis) => value - minimum[axis])
  };
}

function dot(left, right) {
  return left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
}

function normalize(vector) {
  const magnitude = Math.hypot(...vector);
  return magnitude > 0 ? vector.map((value) => value / magnitude) : [0, 0, 1];
}

function cross(left, right) {
  return [
    left[1] * right[2] - left[2] * right[1],
    left[2] * right[0] - left[0] * right[2],
    left[0] * right[1] - left[1] * right[0]
  ];
}

export function buildAxisLine(bounds, axisVector) {
  const axis = normalize(axisVector);
  const halfSpan = bounds.extent.reduce(
    (total, extent, index) => total + (Math.abs(axis[index]) * extent / 2),
    0
  );
  return new Float32Array([
    ...bounds.center.map((value, index) => value + (axis[index] * halfSpan)),
    ...bounds.center.map((value, index) => value - (axis[index] * halfSpan))
  ]);
}

function createLayerGuides(mesh, bounds, rounds, axisVector) {
  const groups = { inc: [], dec: [], neutral: [] };
  const roundGuides = [];
  const axis = normalize(axisVector);
  const helper = Math.abs(axis[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0];
  const basisU = normalize(cross(axis, helper));
  const basisV = normalize(cross(axis, basisU));
  const projections = [];
  for (let index = 0; index < mesh.positions.length; index += 3) {
    projections.push(dot([...mesh.positions.slice(index, index + 3)], axis));
  }
  const minimumProjection = Math.min(...projections);
  const maximumProjection = Math.max(...projections);
  const axisRange = maximumProjection - minimumProjection || Math.max(...bounds.extent);
  const centerProjection = dot(bounds.center, axis);
  for (let roundIndex = 0; roundIndex < rounds.length; roundIndex += 1) {
    const projection = maximumProjection - (((roundIndex + 0.5) / rounds.length) * axisRange);
    const planeCenter = bounds.center.map(
      (value, index) => value + (axis[index] * (projection - centerProjection))
    );
    let radius = 0;
    let nearestDistance = Infinity;
    let nearestRadius = 0;
    for (let index = 0; index < mesh.positions.length; index += 3) {
      const point = [...mesh.positions.slice(index, index + 3)];
      const distance = Math.abs(dot(point, axis) - projection);
      const relative = point.map((value, coordinate) => value - planeCenter[coordinate]);
      const candidateRadius = Math.hypot(dot(relative, basisU), dot(relative, basisV));
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearestRadius = candidateRadius;
      }
      if (distance <= axisRange / Math.max(8, rounds.length * 1.4)) radius = Math.max(radius, candidateRadius);
    }
    radius = radius || nearestRadius;
    if (!(radius > 0)) {
      roundGuides.push(new Float32Array());
      continue;
    }
    const instruction = rounds[roundIndex].instructionZh ?? "";
    const hasIncrease = /\binc\b/.test(instruction);
    const hasDecrease = /\bdec\b/.test(instruction);
    const group = hasIncrease ? "inc" : hasDecrease ? "dec" : "neutral";
    const segments = 32;
    const roundPoints = [];
    for (let segment = 0; segment < segments; segment += 1) {
      for (const point of [segment, segment + 1]) {
        const angle = ((point % segments) / segments) * Math.PI * 2;
        const cosine = Math.cos(angle) * radius;
        const sine = Math.sin(angle) * radius;
        roundPoints.push(...planeCenter.map(
          (value, coordinate) => value + (basisU[coordinate] * cosine) + (basisV[coordinate] * sine)
        ));
      }
    }
    groups[group].push(...roundPoints);
    roundGuides.push(new Float32Array(roundPoints));
  }
  return {
    ...Object.fromEntries(Object.entries(groups).map(([key, value]) => [key, new Float32Array(value)])),
    rounds: roundGuides
  };
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`WebGL shader failed: ${gl.getShaderInfoLog(shader)}`);
  }
  return shader;
}

function createProgram(gl) {
  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, `
    attribute vec3 aPosition;
    attribute vec3 aNormal;
    uniform vec3 uCenter;
    uniform float uScale;
    uniform float uAspect;
    uniform float uRotationX;
    uniform float uRotationY;
    varying float vLight;
    vec3 rotateModel(vec3 point) {
      float cy = cos(uRotationY); float sy = sin(uRotationY);
      point = vec3((point.x * cy) + (point.z * sy), point.y, (-point.x * sy) + (point.z * cy));
      float cx = cos(uRotationX); float sx = sin(uRotationX);
      return vec3(point.x, (point.y * cx) - (point.z * sx), (point.y * sx) + (point.z * cx));
    }
    void main() {
      vec3 point = rotateModel((aPosition - uCenter) * uScale);
      vec3 normal = normalize(rotateModel(aNormal));
      vLight = 0.38 + (0.62 * abs(dot(normal, normalize(vec3(0.35, 0.55, 1.0)))));
      gl_PointSize = 10.0;
      gl_Position = vec4(point.x / uAspect, point.y, point.z * 0.45, 1.0);
    }
  `);
  const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, `
    precision mediump float;
    uniform vec4 uColor;
    uniform float uUnlit;
    varying float vLight;
    void main() { gl_FragColor = vec4(uColor.rgb * mix(vLight, 1.0, uUnlit), uColor.a); }
  `);
  const program = gl.createProgram();
  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`WebGL program failed: ${gl.getProgramInfoLog(program)}`);
  }
  return program;
}

function createGpuMesh(gl, mesh) {
  const positionBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW);
  const normalBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, normalBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, mesh.normals, gl.STATIC_DRAW);
  return { positionBuffer, normalBuffer, count: mesh.positions.length / 3 };
}

export async function mountInputPreview({ file, canvas, axisVector, onContextLost }) {
  const gl = canvas.getContext("webgl", { alpha: false, antialias: true });
  if (!gl) throw new Error("WebGL is unavailable on this device");
  const buffer = await file.arrayBuffer();
  const mesh = file.name.toLowerCase().endsWith(".obj") ? parseObj(buffer) : parseStl(buffer);
  const bounds = boundsOf(mesh);
  const program = createProgram(gl);
  const locations = {
    position: gl.getAttribLocation(program, "aPosition"),
    normal: gl.getAttribLocation(program, "aNormal"),
    center: gl.getUniformLocation(program, "uCenter"),
    scale: gl.getUniformLocation(program, "uScale"),
    aspect: gl.getUniformLocation(program, "uAspect"),
    rotationX: gl.getUniformLocation(program, "uRotationX"),
    rotationY: gl.getUniformLocation(program, "uRotationY"),
    color: gl.getUniformLocation(program, "uColor"),
    unlit: gl.getUniformLocation(program, "uUnlit")
  };
  const original = createGpuMesh(gl, mesh);
  let axis = buildAxisLine(bounds, axisVector);
  let axisMesh = createGpuMesh(gl, lineMesh(axis));
  let startMesh = createGpuMesh(gl, lineMesh(axis.slice(0, 3)));
  const maximumExtent = Math.max(...bounds.extent) || 1;
  let rotationX = -0.42;
  let rotationY = 0.68;
  let zoom = 1;
  let animationFrame = null;

  function bindMesh(gpuMesh) {
    gl.bindBuffer(gl.ARRAY_BUFFER, gpuMesh.positionBuffer);
    gl.enableVertexAttribArray(locations.position);
    gl.vertexAttribPointer(locations.position, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, gpuMesh.normalBuffer);
    gl.enableVertexAttribArray(locations.normal);
    gl.vertexAttribPointer(locations.normal, 3, gl.FLOAT, false, 0, 0);
  }

  function draw(gpuMesh, primitive, color, unlit = false) {
    bindMesh(gpuMesh);
    gl.uniform4fv(locations.color, color);
    gl.uniform1f(locations.unlit, unlit ? 1 : 0);
    gl.drawArrays(primitive, 0, gpuMesh.count);
  }

  function render() {
    animationFrame = null;
    const width = Math.max(1, Math.round(canvas.clientWidth * Math.min(devicePixelRatio, 2)));
    const height = Math.max(1, Math.round(canvas.clientHeight * Math.min(devicePixelRatio, 2)));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.clearColor(0.145, 0.16, 0.14, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(program);
    gl.uniform3fv(locations.center, bounds.center);
    gl.uniform1f(locations.scale, (1.65 / maximumExtent) * zoom);
    gl.uniform1f(locations.aspect, width / height);
    gl.uniform1f(locations.rotationX, rotationX);
    gl.uniform1f(locations.rotationY, rotationY);
    gl.enable(gl.DEPTH_TEST);
    draw(original, gl.TRIANGLES, [0.46, 0.66, 0.58, 0.96]);
    gl.disable(gl.DEPTH_TEST);
    draw(axisMesh, gl.LINES, [0.94, 0.76, 0.3, 0.95], true);
    draw(startMesh, gl.POINTS, [0.94, 0.42, 0.28, 1], true);
  }

  function scheduleRender() {
    if (animationFrame === null) animationFrame = requestAnimationFrame(render);
  }

  const events = new AbortController();
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  canvas.addEventListener("pointerdown", (event) => {
    dragging = true;
    lastX = event.clientX;
    lastY = event.clientY;
    canvas.setPointerCapture(event.pointerId);
  }, { signal: events.signal });
  canvas.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    rotationY += (event.clientX - lastX) * 0.012;
    rotationX += (event.clientY - lastY) * 0.012;
    lastX = event.clientX;
    lastY = event.clientY;
    scheduleRender();
  }, { signal: events.signal });
  canvas.addEventListener("pointerup", () => { dragging = false; }, { signal: events.signal });
  canvas.addEventListener("pointercancel", () => { dragging = false; }, { signal: events.signal });
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    zoom = Math.min(2.5, Math.max(0.55, zoom * Math.exp(-event.deltaY * 0.001)));
    scheduleRender();
  }, { passive: false, signal: events.signal });
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    onContextLost?.();
  }, { signal: events.signal });
  const resizeObserver = new ResizeObserver(scheduleRender);
  resizeObserver.observe(canvas);
  scheduleRender();

  return {
    setAxis(nextAxisVector) {
      axis = buildAxisLine(bounds, nextAxisVector);
      axisMesh = createGpuMesh(gl, lineMesh(axis));
      startMesh = createGpuMesh(gl, lineMesh(axis.slice(0, 3)));
      scheduleRender();
    },
    destroy() {
      events.abort();
      resizeObserver.disconnect();
      if (animationFrame !== null) cancelAnimationFrame(animationFrame);
    }
  };
}

function lineMesh(points) {
  const normals = new Float32Array(points.length);
  for (let index = 2; index < normals.length; index += 3) normals[index] = 1;
  return { positions: points, normals };
}

export async function mountPreview({ descriptor, canvas, rounds, onContextLost }) {
  const gl = canvas.getContext("webgl", { alpha: false, antialias: true });
  if (!gl) throw new Error("WebGL is unavailable on this device");
  const [sourceResponse, gltfResponse, binaryResponse] = await Promise.all([
    fetch(descriptor.assets.original, { cache: "no-store" }),
    fetch(descriptor.assets.generated, { cache: "no-store" }),
    fetch(descriptor.assets.buffer, { cache: "no-store" })
  ]);
  if (!sourceResponse.ok || !gltfResponse.ok || !binaryResponse.ok) {
    throw new Error("preview assets could not be loaded");
  }
  const [sourceBuffer, gltf, generatedBuffer] = await Promise.all([
    sourceResponse.arrayBuffer(),
    gltfResponse.json(),
    binaryResponse.arrayBuffer()
  ]);
  const original = parseStl(sourceBuffer);
  const generated = parseGeneratedMesh(gltf, generatedBuffer);
  const bounds = boundsOf(original, generated);
  const axisVector = descriptor.geometry?.axis?.vector ?? [0, 0, 1];
  const guides = createLayerGuides(generated, bounds, rounds, axisVector);
  const axis = buildAxisLine(bounds, axisVector);
  const program = createProgram(gl);
  const locations = {
    position: gl.getAttribLocation(program, "aPosition"),
    normal: gl.getAttribLocation(program, "aNormal"),
    center: gl.getUniformLocation(program, "uCenter"),
    scale: gl.getUniformLocation(program, "uScale"),
    aspect: gl.getUniformLocation(program, "uAspect"),
    rotationX: gl.getUniformLocation(program, "uRotationX"),
    rotationY: gl.getUniformLocation(program, "uRotationY"),
    color: gl.getUniformLocation(program, "uColor"),
    unlit: gl.getUniformLocation(program, "uUnlit")
  };
  const meshes = {
    original: createGpuMesh(gl, original),
    generated: createGpuMesh(gl, generated),
    axis: createGpuMesh(gl, lineMesh(axis)),
    inc: createGpuMesh(gl, lineMesh(guides.inc)),
    dec: createGpuMesh(gl, lineMesh(guides.dec)),
    neutral: createGpuMesh(gl, lineMesh(guides.neutral)),
    rounds: guides.rounds.map((points) => createGpuMesh(gl, lineMesh(points)))
  };
  const maximumExtent = Math.max(...bounds.extent) || 1;
  let mode = "overlay";
  let rotationX = -0.42;
  let rotationY = 0.68;
  let zoom = 1;
  let selectedRound = 0;
  let animationFrame = null;

  function bindMesh(mesh) {
    gl.bindBuffer(gl.ARRAY_BUFFER, mesh.positionBuffer);
    gl.enableVertexAttribArray(locations.position);
    gl.vertexAttribPointer(locations.position, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, mesh.normalBuffer);
    gl.enableVertexAttribArray(locations.normal);
    gl.vertexAttribPointer(locations.normal, 3, gl.FLOAT, false, 0, 0);
  }

  function draw(mesh, primitive, color, unlit = false) {
    if (mesh.count === 0) return;
    bindMesh(mesh);
    gl.uniform4fv(locations.color, color);
    gl.uniform1f(locations.unlit, unlit ? 1 : 0);
    gl.drawArrays(primitive, 0, mesh.count);
  }

  function render() {
    animationFrame = null;
    const width = Math.max(1, Math.round(canvas.clientWidth * Math.min(devicePixelRatio, 2)));
    const height = Math.max(1, Math.round(canvas.clientHeight * Math.min(devicePixelRatio, 2)));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.clearColor(0.145, 0.16, 0.14, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(program);
    gl.uniform3fv(locations.center, bounds.center);
    gl.uniform1f(locations.scale, (1.65 / maximumExtent) * zoom);
    gl.uniform1f(locations.aspect, width / height);
    gl.uniform1f(locations.rotationX, rotationX);
    gl.uniform1f(locations.rotationY, rotationY);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    if (mode === "original") draw(meshes.original, gl.TRIANGLES, [0.44, 0.69, 0.83, 0.9]);
    if (mode === "generated") draw(meshes.generated, gl.TRIANGLES, [0.84, 0.32, 0.24, 0.92]);
    if (mode === "overlay") {
      gl.depthMask(false);
      draw(meshes.original, gl.TRIANGLES, [0.38, 0.68, 0.86, 0.34]);
      draw(meshes.generated, gl.TRIANGLES, [0.9, 0.3, 0.2, 0.54]);
      gl.depthMask(true);
    }
    gl.disable(gl.DEPTH_TEST);
    draw(meshes.axis, gl.LINES, [0.94, 0.76, 0.3, 0.95], true);
    if (mode !== "original") {
      draw(meshes.neutral, gl.LINES, [0.75, 0.77, 0.72, 0.22], true);
      draw(meshes.inc, gl.LINES, [0.96, 0.38, 0.26, 0.62], true);
      draw(meshes.dec, gl.LINES, [0.38, 0.69, 0.9, 0.62], true);
    }
    draw(meshes.rounds[selectedRound], gl.LINES, [1, 0.84, 0.3, 1], true);
  }

  function scheduleRender() {
    if (animationFrame === null) animationFrame = requestAnimationFrame(render);
  }

  const events = new AbortController();
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  canvas.addEventListener("pointerdown", (event) => {
    dragging = true;
    lastX = event.clientX;
    lastY = event.clientY;
    canvas.setPointerCapture(event.pointerId);
  }, { signal: events.signal });
  canvas.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    rotationY += (event.clientX - lastX) * 0.012;
    rotationX += (event.clientY - lastY) * 0.012;
    lastX = event.clientX;
    lastY = event.clientY;
    scheduleRender();
  }, { signal: events.signal });
  canvas.addEventListener("pointerup", () => { dragging = false; }, { signal: events.signal });
  canvas.addEventListener("pointercancel", () => { dragging = false; }, { signal: events.signal });
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    zoom = Math.min(2.5, Math.max(0.55, zoom * Math.exp(-event.deltaY * 0.001)));
    scheduleRender();
  }, { passive: false, signal: events.signal });
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    onContextLost?.();
  }, { signal: events.signal });
  const resizeObserver = new ResizeObserver(scheduleRender);
  resizeObserver.observe(canvas);
  scheduleRender();

  return {
    setMode(nextMode) {
      if (!["original", "generated", "overlay"].includes(nextMode)) return;
      mode = nextMode;
      scheduleRender();
    },
    setSelectedRound(nextRound) {
      if (!Number.isInteger(nextRound) || nextRound < 0 || nextRound >= meshes.rounds.length) return;
      selectedRound = nextRound;
      scheduleRender();
    },
    destroy() {
      events.abort();
      resizeObserver.disconnect();
      if (animationFrame !== null) cancelAnimationFrame(animationFrame);
    }
  };
}
