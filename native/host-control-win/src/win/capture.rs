//! Screenshots of only the allowed apps' windows: each window is captured on its own with
//! Windows.Graphics.Capture and drawn where it sits on a black canvas the size of the main
//! display, or of the one that was asked for. Nothing else on screen is read, so blocked apps and
//! CodeWrench's own banner never reach an image.

use std::sync::mpsc;
use std::time::Duration;

use ::windows::Foundation::TypedEventHandler;
use ::windows::Graphics::Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem};
use ::windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use ::windows::Graphics::DirectX::DirectXPixelFormat;
use ::windows::Win32::Foundation::{HMODULE, HWND};
use ::windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE, D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP,
};
use ::windows::Win32::Graphics::Direct3D11::{
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ,
    D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
};
use ::windows::Win32::Graphics::Dxgi::IDXGIDevice;
use ::windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use ::windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use ::windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
use ::windows::core::{IInspectable, Interface};

use super::displays;
use super::windows::{app_id_of, app_windows, frame_of, pid_of};
use crate::protocol::{self, CaptureResult, ErrorCode, HelperError, Layer, Rect, Region};

const FRAME_TIMEOUT: Duration = Duration::from_secs(2);

struct Device {
    d3d: ID3D11Device,
    context: ID3D11DeviceContext,
    winrt: IDirect3DDevice,
}

fn create_device() -> ::windows::core::Result<Device> {
    let attempt =
        |driver: D3D_DRIVER_TYPE| -> ::windows::core::Result<(ID3D11Device, ID3D11DeviceContext)> {
            let mut device = None;
            let mut context = None;
            unsafe {
                D3D11CreateDevice(
                    None,
                    driver,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )?;
            }
            Ok((device.unwrap(), context.unwrap()))
        };
    // A machine without a usable GPU (a VM, a CI runner) still has the WARP rasterizer.
    let (d3d, context) =
        attempt(D3D_DRIVER_TYPE_HARDWARE).or_else(|_| attempt(D3D_DRIVER_TYPE_WARP))?;
    let dxgi: IDXGIDevice = d3d.cast()?;
    let inspectable: IInspectable = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? };
    Ok(Device {
        d3d,
        context,
        winrt: inspectable.cast()?,
    })
}

/// One window's pixels: BGRA rows of `width` × `height`, `stride` bytes apart.
struct Captured {
    width: i32,
    height: i32,
    stride: usize,
    pixels: Vec<u8>,
}

fn capture_window(device: &Device, window: HWND) -> ::windows::core::Result<Captured> {
    let interop = ::windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
    let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(window)? };
    let size = item.Size()?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &device.winrt,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        1,
        size,
    )?;
    let session = pool.CreateCaptureSession(&item)?;
    // Older Windows builds lack these; the yellow border and cursor are then simply left as is.
    let _ = session.SetIsBorderRequired(false);
    let _ = session.SetIsCursorCaptureEnabled(false);
    let (sender, receiver) = mpsc::channel();
    pool.FrameArrived(
        &TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(move |pool, _| {
            if let Some(pool) = pool.as_ref()
                && let Ok(frame) = pool.TryGetNextFrame()
            {
                let _ = sender.send(frame);
            }
            Ok(())
        }),
    )?;
    session.StartCapture()?;
    let frame = receiver.recv_timeout(FRAME_TIMEOUT);
    let result = (|| {
        let frame = frame.map_err(|_| {
            ::windows::core::Error::from_hresult(::windows::core::HRESULT(0x8000_000Au32 as i32))
        })?;
        let access: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
        let texture: ID3D11Texture2D = unsafe { access.GetInterface()? };
        let mut description = D3D11_TEXTURE2D_DESC::default();
        unsafe { texture.GetDesc(&mut description) };
        description.Usage = D3D11_USAGE_STAGING;
        description.BindFlags = 0;
        description.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        description.MiscFlags = 0;
        let mut staging = None;
        unsafe {
            device
                .d3d
                .CreateTexture2D(&description, None, Some(&mut staging))?
        };
        let staging = staging.unwrap();
        unsafe { device.context.CopyResource(&staging, &texture) };
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe {
            device
                .context
                .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?
        };
        let stride = mapped.RowPitch as usize;
        let height = description.Height as usize;
        let pixels =
            unsafe { std::slice::from_raw_parts(mapped.pData.cast::<u8>(), stride * height) }
                .to_vec();
        unsafe { device.context.Unmap(&staging, 0) };
        let _ = frame.Close();
        Ok(Captured {
            width: description.Width as i32,
            height: description.Height as i32,
            stride,
            pixels,
        })
    })();
    let _ = session.Close();
    let _ = pool.Close();
    result
}

fn primary() -> Rect {
    unsafe {
        Rect {
            x: 0,
            y: 0,
            width: GetSystemMetrics(SM_CXSCREEN).max(1),
            height: GetSystemMetrics(SM_CYSCREEN).max(1),
        }
    }
}

/// `display_id` picks another display than the main one. `region` stays in input coordinates.
pub fn capture(
    app_ids: &[String],
    max_width: u32,
    max_height: u32,
    region: Option<Region>,
    display_id: Option<&str>,
) -> Result<CaptureResult, HelperError> {
    let failed = |message: String| HelperError::new(ErrorCode::CaptureFailed, message);
    let (screen, main) = match display_id {
        Some(id) => {
            let display = displays::find(id)?;
            (display.frame, display.main)
        }
        None => (primary(), true),
    };
    let area = protocol::capture_area(screen, region);
    let wanted: Vec<String> = app_ids.iter().map(|id| id.to_lowercase()).collect();
    // Front to back from EnumWindows; drawn back to front.
    let windows: Vec<(HWND, Rect)> = app_windows()
        .into_iter()
        .filter(|window| wanted.contains(&app_id_of(pid_of(*window))))
        .filter_map(|window| frame_of(window).map(|frame| (window, frame)))
        .filter(|(_, frame)| frame.intersect(&area).is_some())
        .collect();
    let mut captured = Vec::new();
    if !windows.is_empty() {
        let device =
            create_device().map_err(|error| failed(format!("No Direct3D device: {error}")))?;
        for (window, frame) in windows.iter().rev() {
            match capture_window(&device, *window) {
                Ok(pixels) => captured.push((*frame, pixels)),
                // One window that cannot be captured (it closed, it is protected) stays black.
                Err(_) => continue,
            }
        }
        if captured.is_empty() {
            return Err(failed(
                "None of the approved apps' windows could be captured.".into(),
            ));
        }
    }
    let layers: Vec<Layer> = captured
        .iter()
        .map(|(frame, pixels)| Layer {
            origin: (frame.x, frame.y),
            width: pixels.width,
            height: pixels.height,
            stride: pixels.stride,
            pixels: &pixels.pixels,
            clip: *frame,
            opaque: false,
        })
        .collect();
    protocol::capture_result(area, &layers, max_width, max_height, screen, main).map_err(failed)
}
