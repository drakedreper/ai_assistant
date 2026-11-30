// Batch export of the living room to one GLB, for the Mira web room (plan phase 4).
//
// WHERE THIS RUNS: on the owner's PC, by the integrator, after the Unity Editor has been closed on the NeuMoon project.
// It is NOT part of the Mira repository build and it never touches the NeuMoon project's files except for the one
// temporary copy below:
//   1. copy this file AND Mira.RoomExport.Editor.asmdef into a new folder <NeuMoon>/Assets/Editor/MiraRoomExport/ (git status
//      in NeuMoon first, or take a backup). The asmdef is needed: UniGLTF.Editor (EditorTextureSerializer) is not
//      auto-referenced, so the script does not compile in Assembly-CSharp-Editor (seen on the owner's PC, 2026-11-30).
//   2. run it (batch mode, no Editor window):
//        "C:\Program Files\Unity\Hub\Editor\<version>\Editor\Unity.exe" -batchmode -nographics -quit ^
//          -projectPath "D:\Unityprojects\NeuMoon Beta01" -logFile "%TEMP%\mira-room-export.log" ^
//          -executeMethod Mira.Tools.MiraRoomExport.Run ^
//          -miraScene Assets/Scenes/NeuMoonBase.unity -miraOut "%USERPROFILE%\Mira\content\raw\living-room.glb"
//   3. delete the copied folder (and its .meta) from NeuMoon again. The texture export makes Unity rewrite the .meta files of
//      the textures it reads to the newer import format (about 200 on 2026-11-30; isReadable is unchanged): restore the ones
//      that were clean before with git checkout, so the project is left as it was
//   4. node scripts/content/optimize-room.mjs <raw glb> %USERPROFILE%\Mira\content\rooms\living-room.glb
//
// What it does: opens the scene (batch mode only: it never saves, and it never discards an open Editor's changes),
// takes every active MeshRenderer whose bounds CENTRE lies inside the living room's box, copies each one (mesh, shared
// materials, world position, rotation and scale) under one temporary root, exports that root with UniGLTF (the
// com.vrmc.gltf package that UniVRM 0.131.4 brings) and writes the GLB plus a small report (.report.json: counts and the
// box; no paths of the project). Characters (SkinnedMeshRenderer), lights, cameras, colliders and scripts are left out.
//
// The living room's box is zone "living_room" of Assets/NeuMoon/Data/current_layout.json: x -10..6, z -0.5..11.5,
// floorY 0, height 4. Override with -miraBounds x0,z0,x1,z1,floorY,height (metres, invariant culture).
//
// Materials: UniGLTF writes URP Lit and the built-in Standard shader as glTF PBR. lilToon and other custom shaders fall
// back to a plain material (their colour and main texture only). Whether the URP Lit result looks acceptable is judged
// by eye after the export (it was not run when this was written).
//
// Exit code (batch mode): 0 on success, 1 on any failure (the message goes to the log).
#if UNITY_EDITOR
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using UniGLTF;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace Mira.Tools
{
    public static class MiraRoomExport
    {
        /// <summary>The living room's box in world metres (current_layout.json, zone living_room).</summary>
        public readonly struct RoomBox
        {
            public readonly float X0, Z0, X1, Z1, FloorY, Height;

            public RoomBox(float x0, float z0, float x1, float z1, float floorY, float height)
            {
                X0 = Math.Min(x0, x1); X1 = Math.Max(x0, x1);
                Z0 = Math.Min(z0, z1); Z1 = Math.Max(z0, z1);
                FloorY = floorY; Height = height;
            }

            public static RoomBox LivingRoom => new RoomBox(-10f, -0.5f, 6f, 11.5f, 0f, 4f);

            /// <summary>True when the point is inside the box (a small tolerance on every side, so a floor slab at floorY counts).</summary>
            public bool Contains(Vector3 p, float tolerance = 0.05f)
            {
                return p.x >= X0 - tolerance && p.x <= X1 + tolerance
                    && p.z >= Z0 - tolerance && p.z <= Z1 + tolerance
                    && p.y >= FloorY - tolerance && p.y <= FloorY + Height + tolerance;
            }

            /// <summary>Parse "x0,z0,x1,z1,floorY,height" (invariant culture). Null when malformed.</summary>
            public static RoomBox? Parse(string text)
            {
                if (string.IsNullOrWhiteSpace(text)) return null;
                var parts = text.Split(',');
                if (parts.Length != 6) return null;
                var v = new float[6];
                for (var i = 0; i < 6; i++)
                {
                    if (!float.TryParse(parts[i].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out v[i])) return null;
                    if (float.IsNaN(v[i]) || float.IsInfinity(v[i])) return null;
                }
                if (v[5] <= 0f) return null;
                return new RoomBox(v[0], v[1], v[2], v[3], v[4], v[5]);
            }
        }

        public sealed class Report
        {
            public int Renderers;
            public int Skipped;
            public long Bytes;
            public RoomBox Box;
        }

        /// <summary>-executeMethod entry point (batch mode).</summary>
        public static void Run()
        {
            var code = 1;
            try
            {
                var args = Environment.GetCommandLineArgs();
                var outPath = Arg(args, "-miraOut");
                if (string.IsNullOrEmpty(outPath)) throw new InvalidOperationException("-miraOut <file.glb> is required");
                var box = RoomBox.LivingRoom;
                var boundsArg = Arg(args, "-miraBounds");
                if (boundsArg != null)
                {
                    var parsed = RoomBox.Parse(boundsArg);
                    if (parsed == null) throw new InvalidOperationException("-miraBounds must be x0,z0,x1,z1,floorY,height");
                    box = parsed.Value;
                }
                var scene = Arg(args, "-miraScene");
                if (!string.IsNullOrEmpty(scene))
                {
                    // Opening a scene replaces whatever is open: only ever in batch mode, where nothing can be lost.
                    if (!Application.isBatchMode) throw new InvalidOperationException("-miraScene is for batch mode; use the Mira menu in the open scene");
                    EditorSceneManager.OpenScene(scene, OpenSceneMode.Single);
                }
                var report = Export(outPath, box);
                Debug.Log($"[MiraRoomExport] {report.Renderers} renderers, {report.Skipped} skipped, {report.Bytes} bytes");
                code = 0;
            }
            catch (Exception e)
            {
                Debug.LogError("[MiraRoomExport] failed: " + e);
            }
            finally
            {
                if (Application.isBatchMode) EditorApplication.Exit(code);
            }
        }

        [MenuItem("Mira/Export living room (GLB)...")]
        public static void RunFromMenu()
        {
            var path = EditorUtility.SaveFilePanel("Export living room", "", "living-room.glb", "glb");
            if (string.IsNullOrEmpty(path)) return;
            var report = Export(path, RoomBox.LivingRoom);
            Debug.Log($"[MiraRoomExport] {report.Renderers} renderers, {report.Skipped} skipped, {report.Bytes} bytes");
        }

        /// <summary>Export the room of the open scene to a GLB. The scene is left as it was (copies are destroyed, nothing is saved).</summary>
        public static Report Export(string outPath, RoomBox box)
        {
            if (!outPath.EndsWith(".glb", StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("the output must end with .glb");
            var dir = Path.GetDirectoryName(Path.GetFullPath(outPath));
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

            var report = new Report { Box = box };
            var root = new GameObject("MiraRoom");
            try
            {
                foreach (var r in UnityEngine.Object.FindObjectsByType<MeshRenderer>(FindObjectsSortMode.None))
                {
                    var filter = r.GetComponent<MeshFilter>();
                    if (!r.enabled || !r.gameObject.activeInHierarchy || filter == null || filter.sharedMesh == null || !box.Contains(r.bounds.center))
                    {
                        report.Skipped++;
                        continue;
                    }
                    var copy = new GameObject(r.gameObject.name);
                    copy.transform.SetParent(root.transform, false);
                    copy.transform.SetPositionAndRotation(r.transform.position, r.transform.rotation);
                    copy.transform.localScale = r.transform.lossyScale;
                    copy.AddComponent<MeshFilter>().sharedMesh = filter.sharedMesh;
                    copy.AddComponent<MeshRenderer>().sharedMaterials = r.sharedMaterials;
                    report.Renderers++;
                }
                if (report.Renderers == 0) throw new InvalidOperationException("no renderer lies inside the room's box; check the scene and -miraBounds");

                var data = new ExportingGltfData();
                using (var exporter = new gltfExporter(data, new GltfExportSettings(), textureSerializer: new EditorTextureSerializer()))
                {
                    exporter.Prepare(root);
                    exporter.Export();
                }
                var bytes = data.ToGlbBytes();
                File.WriteAllBytes(outPath, bytes);
                report.Bytes = bytes.LongLength;
            }
            finally
            {
                UnityEngine.Object.DestroyImmediate(root);
            }

            File.WriteAllText(outPath + ".report.json", ReportJson(report), new UTF8Encoding(false));
            return report;
        }

        public static string ReportJson(Report r)
        {
            var inv = CultureInfo.InvariantCulture;
            return "{\"renderers\":" + r.Renderers.ToString(inv) + ",\"skipped\":" + r.Skipped.ToString(inv) + ",\"bytes\":" + r.Bytes.ToString(inv)
                + ",\"box\":{\"x0\":" + r.Box.X0.ToString(inv) + ",\"z0\":" + r.Box.Z0.ToString(inv) + ",\"x1\":" + r.Box.X1.ToString(inv)
                + ",\"z1\":" + r.Box.Z1.ToString(inv) + ",\"floorY\":" + r.Box.FloorY.ToString(inv) + ",\"height\":" + r.Box.Height.ToString(inv) + "}}\n";
        }

        /// <summary>The value after a flag on the command line, or null.</summary>
        public static string Arg(IList<string> args, string flag)
        {
            for (var i = 0; i < args.Count - 1; i++) if (args[i] == flag) return args[i + 1];
            return null;
        }
    }
}
#endif
