//! Where the window goes when it changes size (Electron's
//! `positionForMode`): a prompt opens centred on the display the bar was
//! on, a small view goes back to where the person had put it, and neither
//! ends up off the edge. Physical pixels throughout.

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Area {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// `at` moved as little as it takes for a window of `size` to be all on `area`.
pub fn clamp(at: (i32, i32), size: (i32, i32), area: Area) -> (i32, i32) {
    let fit = |at: i32, start: i32, room: i32| at.min(start + room).max(start);
    (fit(at.0, area.x, area.width - size.0), fit(at.1, area.y, area.height - size.1))
}

pub fn centred(size: (i32, i32), area: Area) -> (i32, i32) {
    clamp((area.x + (area.width - size.0) / 2, area.y + (area.height - size.1) / 2), size, area)
}

/// The display a window is mostly on; the first when it's on none.
pub fn display_of(window: Area, displays: &[Area]) -> Option<Area> {
    let overlap = |d: &Area| {
        let across = (window.x + window.width).min(d.x + d.width) - window.x.max(d.x);
        let down = (window.y + window.height).min(d.y + d.height) - window.y.max(d.y);
        i64::from(across.max(0)) * i64::from(down.max(0))
    };
    // The first of equals: `max_by_key` alone would take the last.
    displays.iter().rev().max_by_key(|d| overlap(d)).copied()
}

#[cfg(test)]
mod tests {
    use super::*;

    const LEFT: Area = Area { x: 0, y: 0, width: 1440, height: 900 };
    const RIGHT: Area = Area { x: 1440, y: -200, width: 1920, height: 1080 };

    #[test]
    fn a_prompt_is_centred_on_the_display_the_bar_was_on() {
        let bar = Area { x: 3000, y: 800, width: 360, height: 72 };
        assert_eq!(display_of(bar, &[LEFT, RIGHT]), Some(RIGHT));
        assert_eq!(centred((360, 600), RIGHT), (2220, 40));
    }

    #[test]
    fn growing_from_a_corner_never_runs_off_screen() {
        assert_eq!(clamp((1400, 860), (360, 600), LEFT), (1080, 300));
        assert_eq!(clamp((-50, -10), (360, 72), LEFT), (0, 0));
        assert_eq!(clamp((100, 100), (360, 72), LEFT), (100, 100), "left where it is when it fits");
        assert_eq!(clamp((10, 10), (2000, 1200), LEFT), (0, 0), "too big for the screen: its title bar stays in reach");
    }

    #[test]
    fn a_bar_left_on_a_display_since_unplugged_comes_back_to_the_first() {
        assert_eq!(display_of(Area { x: 5000, y: 0, width: 68, height: 68 }, &[LEFT, RIGHT]), Some(LEFT));
        assert_eq!(display_of(LEFT, &[]), None);
    }
}
