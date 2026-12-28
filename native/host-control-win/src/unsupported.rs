//! Off Windows the helper speaks the protocol but controls nothing.

use std::sync::mpsc::Sender;

use serde_json::Value;

use crate::permit::{Permit, Stop};
use crate::protocol::{ErrorCode, HelperError, Request};

pub struct Host;

impl Host {
    pub fn new(_lines: Sender<String>, _stop: Stop) -> Self {
        Host
    }

    pub fn handle(&mut self, _request: Request, _permit: &Permit) -> Result<Value, HelperError> {
        Err(HelperError::new(
            ErrorCode::Unsupported,
            "The CodeWrench host control helper only runs on Windows.",
        ))
    }

    pub fn shutdown(&mut self) {}
}
