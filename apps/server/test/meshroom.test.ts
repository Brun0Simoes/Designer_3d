import test from "node:test";
import assert from "node:assert/strict";
import {
  createCustomPipelineDocument,
  validateCustomPipelineDocument,
  type MeshroomPipelineDocument
} from "../src/meshroom.js";

function createBasePipeline(includeSegmentation = false): MeshroomPipelineDocument {
  return {
    header: {
      releaseVersion: "2025.1.0",
      fileVersion: "2.0",
      template: true,
      nodesVersions: {
        CameraInit: "12.0",
        DepthMap: "5.0",
        DepthMapFilter: "4.0",
        FeatureExtraction: "1.3",
        FeatureMatching: "2.0",
        ImageMatching: "2.0",
        MeshFiltering: "3.0",
        Meshing: "7.0",
        PrepareDenseScene: "3.1",
        Publish: "1.3",
        StructureFromMotion: "3.3",
        Texturing: "6.0",
        ...(includeSegmentation
          ? {
              ImageDetectionPrompt: "0.1",
              ImageSegmentationBox: "0.2"
            }
          : {})
      }
    },
    graph: {
      CameraInit_1: {
        nodeType: "CameraInit",
        inputs: {}
      },
      FeatureExtraction_1: {
        nodeType: "FeatureExtraction",
        inputs: {
          input: "{CameraInit_1.output}",
          describerPreset: "normal",
          describerQuality: "normal"
        }
      },
      ImageMatching_1: {
        nodeType: "ImageMatching",
        inputs: {
          input: "{FeatureExtraction_1.input}",
          featuresFolders: ["{FeatureExtraction_1.output}"],
          method: "Exhaustive",
          minNbImages: 0,
          nbMatches: 0,
          nbNeighbors: 0
        }
      },
      FeatureMatching_1: {
        nodeType: "FeatureMatching",
        inputs: {
          input: "{ImageMatching_1.input}",
          featuresFolders: "{ImageMatching_1.featuresFolders}",
          imagePairsList: "{ImageMatching_1.output}",
          describerTypes: "{FeatureExtraction_1.describerTypes}",
          guidedMatching: false,
          crossMatching: true
        }
      },
      StructureFromMotion_1: {
        nodeType: "StructureFromMotion",
        inputs: {
          input: "{FeatureMatching_1.input}",
          featuresFolders: "{FeatureMatching_1.featuresFolders}",
          matchesFolders: ["{FeatureMatching_1.output}"],
          describerTypes: "{FeatureMatching_1.describerTypes}",
          filterTrackForks: false,
          minInputTrackLength: 2,
          minNumberOfObservationsForTriangulation: 2,
          useAutoTransform: true
        }
      },
      PrepareDenseScene_1: {
        nodeType: "PrepareDenseScene",
        inputs: {
          input: "{StructureFromMotion_1.output}",
          ...(includeSegmentation
            ? {
                masksFolders: ["{ImageSegmentationBox_1.output}"]
              }
            : {})
        }
      },
      DepthMap_1: {
        nodeType: "DepthMap",
        inputs: {
          input: "{PrepareDenseScene_1.input}",
          imagesFolder: "{PrepareDenseScene_1.output}",
          downscale: 2,
          maxTCams: 6,
          minViewAngle: 2,
          maxViewAngle: 60
        }
      },
      DepthMapFilter_1: {
        nodeType: "DepthMapFilter",
        inputs: {
          input: "{DepthMap_1.input}",
          depthMapsFolder: "{DepthMap_1.output}",
          minNumOfConsistentCams: 2,
          minNumOfConsistentCamsWithLowSimilarity: 3
        }
      },
      Meshing_1: {
        nodeType: "Meshing",
        inputs: {
          input: "{DepthMapFilter_1.input}",
          depthMapsFolder: "{DepthMapFilter_1.output}",
          maxInputPoints: 1000,
          maxPoints: 1000,
          minStep: 2
        }
      },
      MeshFiltering_1: {
        nodeType: "MeshFiltering",
        inputs: {
          inputMesh: "{Meshing_1.outputMesh}",
          keepLargestMeshOnly: false,
          smoothingIterations: 2,
          filterLargeTrianglesFactor: 60
        }
      },
      Texturing_1: {
        nodeType: "Texturing",
        inputs: {
          input: "{Meshing_1.output}",
          imagesFolder: "{DepthMap_1.imagesFolder}",
          inputMesh: "{MeshFiltering_1.outputMesh}",
          outputMeshFileType: "obj",
          textureSide: 8192,
          downscale: 2,
          useUDIM: true,
          fillHoles: false,
          multiBandDownscale: 4,
          bestScoreThreshold: 0.2
        }
      },
      Publish_1: {
        nodeType: "Publish",
        inputs: {
          inputFiles: ["{Texturing_1.outputMesh}"]
        }
      },
      ...(includeSegmentation
        ? {
            ImageDetectionPrompt_1: {
              nodeType: "ImageDetectionPrompt",
              inputs: {
                input: "{CameraInit_1.output}"
              }
            },
            ImageSegmentationBox_1: {
              nodeType: "ImageSegmentationBox",
              inputs: {
                input: "{ImageDetectionPrompt_1.input}",
                bboxFolder: "{ImageDetectionPrompt_1.output}"
              }
            }
          }
        : {})
    }
  };
}

test("object pipeline strips segmentation nodes and stale references", () => {
  const pipeline = createCustomPipelineDocument(createBasePipeline(true), "object", "quality");

  assert.ok(!("ImageDetectionPrompt_1" in pipeline.graph));
  assert.ok(!("ImageSegmentationBox_1" in pipeline.graph));
  assert.ok(!("ImageDetectionPrompt" in (pipeline.header?.nodesVersions ?? {})));
  assert.ok(!("ImageSegmentationBox" in (pipeline.header?.nodesVersions ?? {})));
  assert.equal(pipeline.graph.PrepareDenseScene_1?.inputs?.masksFolders, undefined);
  assert.equal(JSON.stringify(pipeline).includes("ImageSegmentationBox_1"), false);
  assert.equal(JSON.stringify(pipeline).includes("ImageDetectionPrompt_1"), false);
});

test("object pipeline validation rejects stale segmentation dependencies", () => {
  assert.throws(
    () => validateCustomPipelineDocument("object", createBasePipeline(true)),
    /Pipeline object invalido/
  );
});

test("scene-specific tuning stays distinct across interior and exterior", () => {
  const interior = createCustomPipelineDocument(createBasePipeline(false), "interior", "safe");
  const interiorQuality = createCustomPipelineDocument(createBasePipeline(false), "interior", "quality");
  const exterior = createCustomPipelineDocument(createBasePipeline(false), "exterior", "quality");

  assert.equal(interior.graph.ImageMatching_1?.inputs?.method, "Exhaustive");
  assert.equal(interior.graph.Texturing_1?.inputs?.textureSide, 8192);
  assert.equal(interiorQuality.graph.Texturing_1?.inputs?.textureSide, 8192);
  assert.equal(interior.graph.MeshFiltering_1?.inputs?.keepLargestMeshOnly, false);

  assert.equal(exterior.graph.ImageMatching_1?.inputs?.method, "VocabularyTree");
  assert.equal(exterior.graph.ImageMatching_1?.inputs?.nbMatches, 80);
  assert.equal(exterior.graph.ImageMatching_1?.inputs?.nbNeighbors, 15);
  assert.equal(exterior.graph.MeshFiltering_1?.inputs?.keepLargestMeshOnly, false);
});
