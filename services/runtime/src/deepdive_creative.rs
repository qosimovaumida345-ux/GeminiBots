//! Local, user-requested new documents only. No model-generated source, paths or arguments.
use super::*;
use std::process::{Command, Stdio};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Creation {
    Scene {
        mesh: &'static str,
        material: &'static str,
    },
    Drawing(Vec<&'static str>),
}

fn parse_scene(words: &[&str]) -> Option<Creation> {
    let mut mesh = None;
    let mut material = None;
    let mut textured = false;
    let mut create = false;
    for word in words {
        let shape = match *word {
            "cube" | "kub" => "cube",
            "ball" | "sphere" | "shar" | "sfera" => "sphere",
            "torus" | "halqa" | "donut" => "torus",
            "silindr" | "cylinder" => "cylinder",
            "konus" | "cone" => "cone",
            "wood" | "wooden" | "yog'och" | "yog‘och" | "yog’och" | "yogʻoch" | "yogoch"
            | "marble" | "marmar" | "checker" | "checkered" | "katakli" | "shaxmat" => {
                let kind = match *word {
                    "marble" | "marmar" => "marble",
                    "checker" | "checkered" | "katakli" | "shaxmat" => "checker",
                    _ => "wood",
                };
                if material.replace(kind).is_some() {
                    return None;
                }
                continue;
            }
            "teksturali" | "textured" | "texture" | "tekstura" => {
                textured = true;
                continue;
            }
            "yarat" | "yasagin" | "yasa" | "create" | "make" if !create => {
                create = true;
                continue;
            }
            "blender" | "blenderda" | "blender'da" | "yangi" | "sahnada" | "new" | "scene"
            | "in" | "a" | "an" | "with" | "bilan" | "iltimos" | "please" => continue,
            _ => return None,
        };
        if mesh.replace(shape).is_some() {
            return None;
        }
    }
    let mesh = mesh?;
    if !create || (!textured && material.is_none()) {
        return None;
    }
    let material = material.unwrap_or(match mesh {
        "cube" | "cylinder" => "wood",
        "torus" | "sphere" => "marble",
        _ => "checker",
    });
    Some(Creation::Scene { mesh, material })
}

fn parse_drawing(words: &[&str]) -> Option<Creation> {
    let mut shapes = Vec::new();
    let mut draw = false;
    for word in words {
        let kind = match *word {
            "doira" | "aylana" | "circle" => "circle",
            "yulduz" | "star" => "star",
            "kvadrat" | "square" => "rect",
            "uchburchak" | "triangle" => "polygon",
            "oval" | "ellipse" => "ellipse",
            "chiz" | "chizgin" | "draw" if !draw => {
                draw = true;
                continue;
            }
            "paint" | "paintda" | "paint'da" | "yangi" | "rasmda" | "va" | "and" | "in" | "a"
            | "an" | "new" | "image" | "iltimos" | "please" => continue,
            _ => return None,
        };
        shapes.push(kind);
    }
    (draw && (1..=4).contains(&shapes.len())).then_some(Creation::Drawing(shapes))
}

/// An explicit new scene/image is required. Never infer a request to edit an open project.
pub(super) fn parse(input: &str) -> Option<(Creation, &'static str)> {
    if input.len() > 180 {
        return None;
    }
    let lower = input
        .trim()
        .trim_end_matches(['.', '!'])
        .to_lowercase()
        .replace(',', " ");
    let words: Vec<_> = lower.split_whitespace().collect();
    let uz = words.contains(&"yangi");
    if !uz && !words.contains(&"new") {
        return None;
    }
    if words
        .iter()
        .any(|w| matches!(*w, "blender" | "blenderda" | "blender'da"))
    {
        let request = parse_scene(&words)?;
        Some((
            request,
            if uz {
                "Yangi sahnada shakl yaratdim va tekstura uladim."
            } else {
                "Created a textured mesh in a new Blender scene."
            },
        ))
    } else if words
        .iter()
        .any(|w| matches!(*w, "paint" | "paintda" | "paint'da"))
    {
        let request = parse_drawing(&words)?;
        Some((
            request,
            if uz {
                "Yangi Paint rasmida shakllarni chizdim."
            } else {
                "Drew the shapes in a new Paint document."
            },
        ))
    } else {
        None
    }
}

fn valid_receipt(text: &str, mesh: &str, material: &str) -> bool {
    let fields: Vec<_> = text.split_whitespace().collect();
    fields.len() == 4
        && fields[0] == mesh
        && fields[1] == material
        && fields[2].parse::<usize>().is_ok_and(|n| n >= 6)
        && fields[3] == "768"
}

async fn create_scene(id: &str, seq: u64, esc: u64, mesh: &str, material: &str) -> Result<bool> {
    let app = tokio::task::spawn_blocking(|| {
        desktop::discover_installed_apps(Some("Blender"))
            .into_iter()
            .find(|app| {
                app.source == "Blender Foundation"
                    && app.name == "Blender"
                    && std::path::Path::new(&app.launch_target).is_absolute()
                    && app
                        .launch_target
                        .to_ascii_lowercase()
                        .ends_with("\\blender.exe")
            })
    })
    .await?;
    let Some(app) = app else {
        return Ok(false);
    };
    let scratch = tempfile::tempdir()?;
    let receipt = scratch.path().join("verified");
    guard(id, seq, esc)?;
    // The expression is a packaged constant. Only enum values cross the -- boundary.
    // No file from the user, current workspace or an LLM is loaded or executed.
    let mut child = Command::new(&app.launch_target)
        .args([
            "--factory-startup",
            "--disable-autoexec",
            "--python-exit-code",
            "7",
            "--python-expr",
            include_str!("blender_scene.py"),
            "--",
            mesh,
            material,
        ])
        .arg(&receipt)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    let pid = child.id();
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(40) {
        guard_session(id, seq, esc)?;
        if child.try_wait()?.is_some() {
            return Ok(false);
        }
        if std::fs::read_to_string(&receipt).is_ok_and(|r| valid_receipt(&r, mesh, material)) {
            let found = tokio::task::spawn_blocking(move || {
                desktop::get_visible_windows().iter().any(|w| {
                    w.pid == pid
                        && w.process_name.eq_ignore_ascii_case("blender.exe")
                        && allowed_window(w)
                        && w.width >= 480
                        && w.height >= 320
                        && !desktop::is_window_minimized(w.hwnd)
                })
            })
            .await?;
            if found {
                return Ok(true);
            }
        }
        sleep(Duration::from_millis(140)).await;
    }
    Ok(false)
}

fn shape_at(kind: &str, side: u32) -> desktop::DrawShape {
    desktop::DrawShape {
        kind: kind.into(),
        cx: Some(500.0),
        cy: Some(500.0),
        rx: Some(360.0),
        ry: Some(if kind == "ellipse" { 245.0 } else { 360.0 }),
        segments: Some((side / 2).clamp(32, 96) as _),
        ..Default::default()
    }
}

async fn draw(state: &AppState, id: &str, seq: u64, esc: u64, shapes: &[&str]) -> Result<bool> {
    // The default Paint tool and empty canvas are safe only in a new, owned instance.
    let paint_open = || {
        desktop::get_visible_windows()
            .iter()
            .any(|w| w.process_name.eq_ignore_ascii_case("mspaint.exe"))
    };
    if tokio::task::spawn_blocking(paint_open).await? {
        return Ok(false);
    }
    let exe = tokio::task::spawn_blocking(|| {
        desktop::discover_installed_apps(Some("Paint"))
            .into_iter()
            .find(|app| app.source == "Windows Paint" && app.name == "Paint")
    })
    .await?;
    let Some(exe) = exe else { return Ok(false); };
    guard(id, seq, esc)?;
    let child = Command::new(exe.launch_target).spawn()?;
    let pid = child.id();
    let start = Instant::now();
    let hwnd = loop {
        let window = tokio::task::spawn_blocking(move || {
            desktop::get_visible_windows().into_iter().find(|w| {
                w.pid == pid
                    && w.process_name.eq_ignore_ascii_case("mspaint.exe")
                    && allowed_window(w)
                    && w.width >= 600
                    && w.height >= 440
                    && native::is_foreground_hwnd(w.hwnd)
            })
        })
        .await?;
        if let Some(w) = window {
            break w.hwnd;
        }
        if start.elapsed() > Duration::from_secs(10) {
            return Ok(false);
        }
        abortable_sleep(id, seq, esc, 140).await?;
    };
    abortable_sleep(id, seq, esc, 900).await?;
    let Some(bounds @ (l, t, r, b)) = native::dwm_window_bounds(hwnd) else {
        return Ok(false);
    };
    let n = shapes.len() as i32;
    let side = ((r - l) * 2 / (3 * n)).min((b - t) / 3).min(250);
    let y = t + (b - t) * 59 / 100;
    for (i, kind) in shapes.iter().enumerate() {
        let x = (l + r) / 2 + (2 * i as i32 + 1 - n) * side / 2;
        if !native::is_foreground_hwnd(hwnd)
            || native::dwm_window_bounds(hwnd) != Some(bounds)
            || window_pid_at_hwnd(hwnd) != pid
            || window_at_point_meta(x, y).0 != hwnd
        {
            return Ok(false);
        }
        let Some(patch) = desktop::capture_point_patch_signature(x, y, side / 2) else {
            return Ok(false);
        };
        if patch.is_empty() || patch.iter().any(|p| *p < 245) {
            return Ok(false);
        }
        let slot = Scope {
            hwnd,
            pid,
            process_name: "mspaint.exe".into(),
            mon_x: x - side / 2,
            mon_y: y - side / 2,
            mon_w: side as u32,
            mon_h: side as u32,
            ..Default::default()
        };
        let step = Proposal {
            action: "draw_strokes".into(),
            shapes: Some(vec![shape_at(kind, side as u32)]),
            smooth: Some(false),
            ..Default::default()
        };
        if !execute_step_action(state, id, seq, &slot, &step, esc)
            .await?
            .verified
        {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(super) async fn execute(
    request: &Creation,
    state: &AppState,
    id: &str,
    seq: u64,
    esc: u64,
) -> Result<bool> {
    match request {
        Creation::Scene { mesh, material } => create_scene(id, seq, esc, mesh, material).await,
        Creation::Drawing(shapes) => draw(state, id, seq, esc, shapes).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_materials_and_shapes_without_dynamic_code() {
        for mesh in ["sphere", "torus", "cube", "cylinder", "cone"] {
            for material in ["marble", "wood", "checker"] {
                let prompt = format!("Create a new {material} {mesh} in Blender");
                assert_eq!(
                    parse(&prompt).unwrap().0,
                    Creation::Scene { mesh, material }
                );
            }
        }
        assert_eq!(
            parse("Blenderda yangi sahnada teksturali halqa yarat!")
                .unwrap()
                .0,
            Creation::Scene {
                mesh: "torus",
                material: "marble"
            }
        );
        assert_eq!(
            parse("Blenderda yangi yog‘och teksturali shar yasa")
                .unwrap()
                .0,
            Creation::Scene {
                mesh: "sphere",
                material: "wood"
            }
        );
        assert!(valid_receipt("torus marble 5760 768", "torus", "marble"));
        for bad in [
            "cube marble 6 768",
            "torus wood 0 768",
            "torus marble 20",
            "torus marble 0 768",
        ] {
            assert!(!valid_receipt(bad, "torus", "marble"));
        }
    }

    #[test]
    fn rejects_other_files_compound_goals_and_negation() {
        for input in [
            "Blenderda yog'och kub yarat",
            "Blenderda yangi kub yaratma",
            "don't create a new marble cube in blender",
            "create a new marble sphere and export in Blender",
            "Blenderda yangi yog'och kub yarat --python evil.py",
            "Blenderda yangi yog'och kub yarat?",
            "paintda yangi doira chizma",
            "draw a new circle red in paint",
            "draw circle in paint",
            "draw a new square, square, square, square, square in paint",
        ] {
            assert!(parse(input).is_none(), "{input}");
        }
    }

    #[test]
    fn each_paint_shape_generates_a_closed_path_inside_its_slot() {
        let (Creation::Drawing(shapes), _) =
            parse("Paintda yangi rasmda doira, uchburchak, kvadrat va yulduz chiz").unwrap()
        else {
            panic!()
        };
        assert_eq!(shapes, ["circle", "polygon", "rect", "star"]);
        for shape in shapes {
            let path = desktop::expand_shape_to_stroke(&shape_at(shape, 200)).unwrap();
            assert!(path
                .iter()
                .all(|(x, y)| (0.0..=1000.0).contains(x) && (0.0..=1000.0).contains(y)));
            let (a, b) = (path[0], path[path.len() - 1]);
            assert!((a.0 - b.0).abs() < 0.01 && (a.1 - b.1).abs() < 0.01);
        }
    }
}
