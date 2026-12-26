//go:build windows

package localapp

import (
	"runtime"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestNotifyIconDataWSizeMatchesWin32ABI(t *testing.T) {
	if runtime.GOARCH == "amd64" || runtime.GOARCH == "arm64" {
		if got := unsafe.Sizeof(notifyIconDataW{}); got != 976 {
			t.Fatalf("notifyIconDataW size = %d, want 976", got)
		}
	}
}

func TestBuildBackgroundNoticeNIDUsesNektarIcon(t *testing.T) {
	const (
		fakeHWND    = uintptr(0x100)
		fakeSmall   = uintptr(0x200)
		fakeBalloon = uintptr(0x300)
	)

	nid := buildBackgroundNoticeNID(fakeHWND, fakeSmall, fakeBalloon)
	if nid.CbSize != uint32(unsafe.Sizeof(nid)) {
		t.Fatalf("CbSize = %d, want %d", nid.CbSize, unsafe.Sizeof(nid))
	}
	if nid.UFlags != (nifInfo | nifIcon) {
		t.Fatalf("UFlags = 0x%x, want 0x%x", nid.UFlags, nifInfo|nifIcon)
	}
	if nid.HIcon != fakeSmall {
		t.Fatalf("HIcon = 0x%x, want 0x%x", nid.HIcon, fakeSmall)
	}
	if nid.HBalloonIcon != fakeBalloon {
		t.Fatalf("HBalloonIcon = 0x%x, want 0x%x", nid.HBalloonIcon, fakeBalloon)
	}
	if nid.DwInfoFlags != (niifUser | niifLargeIcon) {
		t.Fatalf("DwInfoFlags = 0x%x, want 0x%x", nid.DwInfoFlags, niifUser|niifLargeIcon)
	}
	if got := windows.UTF16ToString(nid.SzInfoTitle[:]); got != "Nektar is still protecting your AI agents" {
		t.Fatalf("SzInfoTitle = %q", got)
	}

	fallbackSmall := buildBackgroundNoticeNID(fakeHWND, fakeSmall, 0)
	if fallbackSmall.DwInfoFlags != niifUser || fallbackSmall.HBalloonIcon != fakeSmall {
		t.Fatalf("small fallback flags=0x%x icon=0x%x", fallbackSmall.DwInfoFlags, fallbackSmall.HBalloonIcon)
	}
	fallbackInfo := buildBackgroundNoticeNID(fakeHWND, 0, 0)
	if fallbackInfo.DwInfoFlags != niifInfo || fallbackInfo.UFlags != nifInfo || fallbackInfo.HBalloonIcon != 0 {
		t.Fatalf("info fallback flags=0x%x uflags=0x%x icon=0x%x", fallbackInfo.DwInfoFlags, fallbackInfo.UFlags, fallbackInfo.HBalloonIcon)
	}
}

func TestRenderOfficialIconPixelsSizesAndCorners(t *testing.T) {
	for _, sz := range []int{32, 64} {
		pixels := make([]uint32, sz*sz)
		if !renderOfficialIconPixels(pixels, sz) {
			t.Fatalf("renderOfficialIconPixels(%d) failed", sz)
		}
		if pixels[0] != 0 || pixels[sz-1] != 0 || pixels[(sz-1)*sz] != 0 || pixels[sz*sz-1] != 0 {
			t.Fatalf("sz=%d expected transparent rounded corners", sz)
		}
		var amberCount int
		for _, p := range pixels {
			a := (p >> 24) & 0xff
			r := (p >> 16) & 0xff
			g := (p >> 8) & 0xff
			b := p & 0xff
			if r > a || g > a || b > a {
				t.Fatalf("sz=%d non-premultiplied pixel 0x%08x", sz, p)
			}
			if a == 255 && r > 200 && g > 120 && b < 80 {
				amberCount++
			}
		}
		if amberCount < sz*sz/8 {
			t.Fatalf("sz=%d amberCount=%d too low", sz, amberCount)
		}
	}
}
