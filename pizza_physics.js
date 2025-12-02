(function(global){
// Módulo de física y spawner de pizzas (expuesto como window.PizzaPhysics)
function createPizzaModule({ State, groups, logToScreen, THREE, CANNON, BufferGeometryUtils, GLTFLoader }) {
    const { GROUP_FLOOR, GROUP_PIZZA, GROUP_NADIA, GROUP_KNOBS } = groups;
    const HEAD_SLIDE_RATE = 0.005;

    // --- NUEVO: Función auxiliar para recalcular pesos de huesos en cualquier geometría ---
    // Esto permite que al cortar la pizza, la nueva malla sepa cómo doblarse sin reiniciar la física.
    function applyProceduralSkinning(geometry, segments, totalLength) {
        const segLen = totalLength / segments;
        const pos = geometry.attributes.position;
        const idxs = [], ws = [];
        
        for(let i=0; i<pos.count; i++){
            // La lógica original usaba Math.abs sobre Z para mapear los huesos
            const z = Math.abs(pos.getZ(i));
            const bFloat = (z - (segLen/2)) / segLen;
            
            let iA = Math.floor(bFloat), iB = iA + 1;
            let wB = bFloat - iA, wA = 1.0 - wB;
            
            if(iA < 0) { iA=0; iB=0; wA=1; wB=0; }
            if(iA >= segments-1) { iA=segments-1; iB=segments-1; wA=1; wB=0; }
            
            idxs.push(iA+1, iB+1, 0, 0); 
            ws.push(wA, wB, 0, 0);
        }
        
        geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(idxs, 4));
        geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(ws, 4));
    }
    // ------------------------------------------------------------------------------------

    const PizzaSystem = {
        processGeometry: (geometries, opts = {}) => {
            const keepScale = !!opts.keepScale;
            let merged = geometries[0];
            if(geometries.length > 1 && BufferGeometryUtils.mergeGeometries) merged = BufferGeometryUtils.mergeGeometries(geometries, false);
            merged.computeBoundingBox();
            const c = new THREE.Vector3(); merged.boundingBox.getCenter(c);
            merged.translate(-c.x, -c.y, -c.z);
            const s = new THREE.Vector3(); merged.boundingBox.getSize(s);
            if (!keepScale) {
                const scale = 2.5 / Math.max(s.x, s.y, s.z);
                merged.scale(scale, scale, scale);
            }
            return merged;
        },

        createMesh: (baseGeo, segments) => {
            const userScale = Math.min(Math.max(State.params.pizzaScale || 1.0, 0.9), 3.0);
            const baseLen = 2.5;
            const lenScaled = baseLen * userScale; 
            
            const geo = baseGeo.clone();
            
            // Transformaciones originales intactas
            geo.rotateY(THREE.MathUtils.degToRad(100)); 
            geo.translate(0, 0, -baseLen/2); 
            geo.scale(userScale, userScale, userScale);

            // Aplicamos skinning usando la nueva función auxiliar (mantiene la lógica original)
            applyProceduralSkinning(geo, segments, lenScaled);

            // Creación de huesos (INTACTO)
            const segLen = lenScaled / segments;
            const bones = [];
            const root = new THREE.Bone(); root.name="Root"; bones.push(root);
            for(let i=0; i<segments; i++){
                const b = new THREE.Bone(); b.position.z = -(segLen*i + segLen/2);
                root.add(b); bones.push(b);
            }
            
            const material = new THREE.MeshBasicMaterial({ 
                side: THREE.DoubleSide,
                color: 0xffffff,
                skinning: true
            });

            if (State.pizzaTexture) {
                logToScreen(">>> PINTANDO PIZZA CON TEXTURA RECUPERADA DEL PARSER");
                material.map = State.pizzaTexture;
                material.map.colorSpace = THREE.SRGBColorSpace; 
                material.map.flipY = false; 
            } else {
                logToScreen(">>> FALLBACK FINAL: Naranja");
                material.color.setHex(0xffaa00);
            }

            const mesh = new THREE.SkinnedMesh(geo, material);
            mesh.add(root); mesh.bind(new THREE.Skeleton(bones)); mesh.castShadow = true; mesh.frustumCulled = false;
            return { mesh, lenScaled }; // Devolvemos lenScaled para usarlo en updates
        },

        createPhysics: (mesh, startPos) => {
            // Obtenemos info del mesh (asumiendo que viene de createMesh)
            // Calculamos parámetros físicos idénticos al original
            const bones = mesh.skeleton.bones.filter(b => b.name !== "Root");
            const segmentCount = State.params.segments;
            const scale = Math.min(Math.max(State.params.pizzaScale || 1.0, 0.9), 3.0);
            const baseLen = 2.5;
            const lenScaled = baseLen * scale;          
            const segmentLength = lenScaled / segmentCount;
            const baseRadius = 0.6 * (baseLen / segmentCount);
            const radius = baseRadius * scale;          
            const bodies = [];
            let prevBody = null;
            const startX = startPos.x + (Math.random()-0.5)*0.5 * scale;
            const startY = startPos.y + 5.0 * scale; 
            const startZ = startPos.z - 0.5 * scale; 
            
            mesh.position.set(0, 0, 0); 
            mesh.scale.set(1, 1, 1); 
            mesh.position.y = 0; 

            const physicsRadius = radius * 1.2; 

            const controller = {
                mesh, bodies, bones, stuckSegments: [], isPeeling: false, isDragging: false, stickStartTime: null, lastPeelTime: 0,
                weldConstraints: [], isSliding: false, slidingStart: 0, lastSlidePos: 0,
                
                // --- NUEVO MÉTODO: HOT-SWAP DE GEOMETRÍA ---
                updateGeometry: function(newGeometry) {
                    if (!newGeometry) return;
                    // Recalcular pesos para la nueva geometría basada en la longitud actual
                    // IMPORTANTE: Asume que newGeometry ya viene escalada y rotada correctamente
                    // (el CSG suele conservar la transform world, así que lo manejaremos en el HTML)
                    applyProceduralSkinning(newGeometry, segmentCount, lenScaled);
                    
                    // Reemplazo en caliente
                    if (this.mesh.geometry) this.mesh.geometry.dispose();
                    this.mesh.geometry = newGeometry;
                    
                    // No tocamos skeleton ni bind, el mesh se actualiza solo
                },
                // -------------------------------------------

                update: () => {
                    // --- LÓGICA DE FÍSICA INTACTA ---
                    const activeDrag = State.params.drag; 
                    
                    if (controller.stickStartTime && !controller.isPeeling) {
                        if (Date.now() - controller.stickStartTime > State.params.peelDelay) {
                            controller.isPeeling = true; controller.lastPeelTime = Date.now();
                        }
                    }
                    if (controller.isPeeling) {
                        if (Date.now() - controller.lastPeelTime > State.params.peelSpeed) {
                            const b = controller.stuckSegments.pop(); 
                            if (b) {
                                b.isStuck = false; b.stuckToStatic = false; b.wakeUp();
                                b.applyForce(new CANNON.Vec3(0, -1, 2), b.position); 
                            } else {
                                controller.isPeeling = false; controller.stickStartTime = null;
                            }
                            controller.lastPeelTime = Date.now();
                        }
                    }
                    
                    const headPos = State.headBody ? State.headBody.position : null;
                    
                    bodies.forEach((b, i) => {
                        if (headPos && !controller.isDragging) {
                            const dist = b.position.distanceTo(headPos);
                            const contactThreshold = State.headRadius + physicsRadius + 0.05;
                            const innerContactZone = State.headRadius + 0.2; 

                            if (dist < contactThreshold) { 
                                if (dist < innerContactZone) {
                                    if (!b.isNailed) {
                                        const pivotA = new CANNON.Vec3();
                                        State.headBody.pointToLocalFrame(b.position, pivotA);
                                        
                                        const lock = new CANNON.LockConstraint(State.headBody, b, { 
                                            maxForce: 1e8,
                                            pivotA: pivotA,
                                            pivotB: new CANNON.Vec3(0, 0, 0)
                                        });
                                        State.world.addConstraint(lock);
                                        
                                        b.isNailed = true;
                                        controller.isSliding = true; 
                                        controller.slidingStart = Date.now();
                                        controller.lastSlidePos = b.position.y;
                                        controller.weldConstraints.push(lock);
                                        b.wakeUp();
                                    }
                                    const toCenter = new CANNON.Vec3();
                                    headPos.vsub(b.position, toCenter);
                                    toCenter.normalize();
                                    const stickForce = toCenter.scale(50.0 * 0.02); 
                                    b.applyForce(stickForce, b.position);
                                } else {
                                    const horizontalForce = new CANNON.Vec3(headPos.x - b.position.x, 0, headPos.z - b.position.z);
                                    horizontalForce.normalize();
                                    horizontalForce.scale(50.0 * 0.2, horizontalForce);
                                    b.applyForce(horizontalForce, b.position);
                                }
                            }
                        }

                        if (!b.isNailed) {
                            if (b.stuckToStatic) {
                                b.velocity.set(0,0,0); b.angularVelocity.set(0,0,0);
                            } else if (b.position.y < -10.0) {
                                b.velocity.set(0,0,0); b.angularVelocity.set(0,0,0);
                            } else {
                                b.linearDamping = activeDrag;
                                b.angularDamping = 0.01; 
                            }
                        }

                        const localZ = new CANNON.Vec3(0, 0, 1);
                        const worldZ = new CANNON.Vec3();
                        b.quaternion.vmult(localZ, worldZ);
                        
                        const twistSpeed = b.angularVelocity.dot(worldZ);
                        const correction = worldZ.scale(twistSpeed);
                        b.angularVelocity.vsub(correction, b.angularVelocity);

                        if (controller.isSliding) {
                            if (b.collisionFilterMask !== b.originalMask) b.collisionFilterMask = b.originalMask;

                            const headPos = State.headBody.position;
                            const minHeadDist = (State.headRadius || 0) + physicsRadius + 0.02;
                            const toHead = new CANNON.Vec3(b.position.x - headPos.x, b.position.y - headPos.y, b.position.z - headPos.z);
                            const headDist = toHead.length();
                            if (headDist > 0 && headDist < minHeadDist) {
                                const correctionHead = (minHeadDist - headDist) + 0.005;
                                toHead.scale(1 / headDist, toHead);
                                b.position.vadd(toHead.scale(correctionHead), b.position);
                                const vn = b.velocity.dot(toHead);
                                if (vn < 0) b.velocity.vsub(toHead.scale(vn), b.velocity);
                            }

                            if (State.bodyCapsule && State.capsuleRadius && State.capsuleHalfHeight !== undefined) {
                                const capPos = State.bodyCapsule.position;
                                const dy = b.position.y - capPos.y;
                                const clampedY = Math.max(-State.capsuleHalfHeight, Math.min(State.capsuleHalfHeight, dy));
                                const nearest = new CANNON.Vec3(capPos.x, capPos.y + clampedY, capPos.z);
                                const offset = new CANNON.Vec3(b.position.x - nearest.x, b.position.y - nearest.y, b.position.z - nearest.z);
                                let dist = offset.length();
                                const minCapDist = State.capsuleRadius + physicsRadius + 0.02;
                                if (dist < minCapDist) {
                                    if (dist < 1e-6) { offset.set(1, 0, 0); dist = 1; }
                                    offset.scale(1 / dist, offset);
                                    const correctionCap = (minCapDist - dist) + 0.01;
                                    b.position.vadd(offset.scale(correctionCap), b.position);
                                    const vn2 = b.velocity.dot(offset);
                                    if (vn2 < 0) b.velocity.vsub(offset.scale(vn2), b.velocity);
                                }
                            }

                            const minFloorY = physicsRadius + 0.002;
                            if (b.position.y < minFloorY) {
                                b.position.y = minFloorY;
                                if (b.velocity.y < 0) b.velocity.y = 0;
                            }

                            const now = Date.now();
                            if (controller.slidingStart && (now - controller.slidingStart) > 2000) {
                                controller.weldConstraints.forEach(c => State.world.removeConstraint(c));
                                controller.weldConstraints = [];
                                controller.isSliding = false;
                                controller.bodies.forEach(seg => { 
                                    seg.isNailed = false; 
                                    seg.mass = seg.originalMass; 
                                    seg.updateMassProperties(); 
                                    seg.collisionFilterMask = seg.originalMask;
                                });
                                controller.slidingStart = 0;
                                controller.lastSlidePos = 0;
                            }
                        } else if (b.collisionFilterMask !== b.originalMask) {
                            b.collisionFilterMask = b.originalMask;
                        }

                        if (b.isNailed && controller.weldConstraints.length) {
                            for (const lock of controller.weldConstraints) {
                                if ((lock.bodyA === State.headBody && lock.bodyB === b) || (lock.bodyB === State.headBody && lock.bodyA === b)) {
                                    if (lock.pivotA) {
                                        const minY = -State.headRadius * 1.2; 
                                        lock.pivotA.y = Math.max(minY, lock.pivotA.y - HEAD_SLIDE_RATE);
                                    }
                                }
                            }
                        }
                    });
                    
                    const refAxis = new THREE.Vector3(0, 0, -1); 
                    
                    for(let i=0; i<bodies.length; i++) {
                        const bone = bones[i];
                        const body = bodies[i];
                        
                        if (i === 0) {
                            bone.position.copy(body.position);
                        } else {
                            const prevBone = bones[i-1];
                            let physicsDir = new THREE.Vector3().subVectors(body.position, prevBone.position);
                            if (physicsDir.lengthSq() < 0.001) physicsDir.set(0, 0, -1).applyQuaternion(prevBone.quaternion);
                            else physicsDir.normalize();
                            const moveVec = physicsDir.clone().multiplyScalar(segmentLength);
                            bone.position.copy(prevBone.position).add(moveVec);
                        }

                        let forward;
                        if (i < bodies.length - 1) {
                            forward = new THREE.Vector3().subVectors(bodies[i+1].position, bone.position).normalize();
                        } else {
                            forward = new THREE.Vector3().subVectors(bone.position, bones[i-1].position).normalize();
                        }
                        if (forward.lengthSq() < 0.0001) forward.set(0, -1, 0);
                        bone.quaternion.setFromUnitVectors(refAxis, forward);
                    }
                }
            };

            // --- CREACIÓN DE CUERPOS FÍSICOS (INTACTO) ---
            for(let i=0; i<segmentCount; i++) {
                const isLast = i === segmentCount - 1;
                const massBase = isLast ? 8.0 : 4.0; 
                const mass = massBase * Math.max(Math.pow(scale, 3), 0.1); 
                const b = new CANNON.Body({ 
                    mass: mass, 
                    material: State.matPizza, 
                    position: new CANNON.Vec3(startX, startY, startZ + (i * segmentLength * 0.9)), 
                    linearDamping: 0.2, 
                    angularDamping: 0.01 
                });
                
                b.originalMass = mass;
                b.isNailed = false;

                b.updateMassProperties();
                b.inertia.z *= 1000; 
                b.invInertia.z = 1 / b.inertia.z;
                b.updateInertiaWorld();

                const angle = Math.atan2(2.0, 8.0); 
                b.quaternion.setFromEuler(angle + Math.PI/2, Math.PI, 0);
                
                b.ccdSpeedThreshold = 0.05; b.ccdIterations = 10;
                
                b.addShape(new CANNON.Sphere(physicsRadius)); 
                
                b.collisionFilterGroup = GROUP_PIZZA; 
                b.collisionFilterMask = GROUP_FLOOR | GROUP_NADIA | GROUP_KNOBS; 
                b.originalMask = b.collisionFilterMask;
                
                b.isStuck = false; b.stuckToStatic = false; b.isTouchingHead = false; b.lastHeadContact = 0;
                
                b.addEventListener("collide", (e) => {
                    if (!b.stuckToStatic && !controller.isPeeling && !controller.isSliding) {
                        if(e.body.collisionFilterGroup === GROUP_KNOBS || e.body.collisionFilterFilterGroup === GROUP_FLOOR) { 
                            b.isStuck = true; b.stuckToStatic = true; controller.stuckSegments.push(b);
                            if (!controller.stickStartTime) controller.stickStartTime = Date.now();
                        }
                    }
                });
                State.world.addBody(b); bodies.push(b);
                if(prevBody) {
                    const c = new CANNON.ConeTwistConstraint(prevBody, b, {
                        pivotA: new CANNON.Vec3(0, 0, segmentLength / 2),
                        pivotB: new CANNON.Vec3(0, 0, -segmentLength / 2),
                        axisA: new CANNON.Vec3(0, 0, 1),
                        axisB: new CANNON.Vec3(0, 0, 1),
                        maxCone: Math.PI / 2, 
                        maxTwist: 0,          
                        twistEquationStiffness: 1e9,    
                        twistEquationRelaxation: 0      
                    });
                    State.world.addConstraint(c);
                }
                prevBody = b;
            }
            State.scene.add(mesh);
            State.activePizzas.push(controller);
        },
    };

    function attachFileInput(fileInput, spawnBtn) {
        if (!fileInput) return;
        const loader = new GLTFLoader();
        fileInput.addEventListener('change', (e) => {
            const file = e.target.files[0];
            if(!file) return;
            logToScreen("Cargando archivo: " + file.name);
            
            loader.load(URL.createObjectURL(file), async (gltf) => {
                logToScreen("GLTF parseado.");
                
                let bestGeo = null;
                let maxVerts = 0;
                gltf.scene.traverse(c => { 
                    if(c.isMesh) {
                        const verts = c.geometry.attributes.position.count;
                        if (verts > maxVerts) {
                            maxVerts = verts;
                            bestGeo = c.geometry.clone();
                        }
                    }
                });

                try {
                    const textures = await gltf.parser.getDependencies('texture');
                    if (textures && textures.length > 0) {
                        State.pizzaTexture = textures[0];
                        logToScreen(`¶­EXITO! ${textures.length} textura(s) extraÇðda(s) del parser.`);
                    } else {
                        logToScreen("ADVERTENCIA: El parser no devolviÇü texturas.");
                    }
                } catch(err) {
                    logToScreen("Error al obtener dependencias: " + err.message);
                }
                
                if(bestGeo) {
                    State.pizzaGeometry = PizzaSystem.processGeometry([bestGeo]); 
                    if (spawnBtn) spawnBtn.disabled = false;
                } else {
                    logToScreen("ERROR: No geometry found.");
                }
            }, undefined, (err) => logToScreen("Error Carga: " + err.message));
        });
    }

    function spawnPizza(charPos) {
        if(!State.pizzaGeometry) return;
        const meshObj = PizzaSystem.createMesh(State.pizzaGeometry, State.params.segments);
        PizzaSystem.createPhysics(meshObj.mesh, charPos);
    }

    function spawnPizzaWithGeometry(charPos, customGeometry) {
        const geom = customGeometry || State.pizzaGeometry;
        if(!geom) return;
        const meshObj = PizzaSystem.createMesh(geom, State.params.segments);
        PizzaSystem.createPhysics(meshObj.mesh, charPos);
    }

    return { attachFileInput, spawnPizza, spawnPizzaWithGeometry, processGeometry: PizzaSystem.processGeometry };
}

global.PizzaPhysics = { createPizzaModule };
})(window);