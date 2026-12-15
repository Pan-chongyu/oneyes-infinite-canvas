"""Offline build of the bundled 4x photo model. See web/public/models/README.md."""
import hashlib
import sys
from pathlib import Path

import onnx
import torch
from torch import nn


class Photo4x(nn.Module):
    def __init__(self):
        super().__init__()
        layers = []
        for i in range(33):
            layers.extend([nn.Conv2d(64 if i else 3, 64, 3, padding=1), nn.PReLU(64)])
        self.body = nn.Sequential(*layers, nn.Conv2d(64, 48, 3, padding=1))

    def forward(self, rgb):
        detail = nn.functional.pixel_shuffle(self.body(rgb), 4)
        return detail + nn.functional.interpolate(rgb, scale_factor=4, mode="nearest")


if __name__ == "__main__":
    weights = Path(sys.argv[1])
    if hashlib.sha256(weights.read_bytes()).hexdigest() != "1641f8c4464b9f097c9fdda5589273713f67cf59f3d909e0bd688f0cee269dca":
        raise ValueError("Expected the official v0.2.5.0 realesr-general-wdn-x4v3 checkpoint")
    model = Photo4x().eval()
    model.load_state_dict(torch.load(weights, map_location="cpu", weights_only=True)["params"], strict=True)
    target = Path(__file__).resolve().parents[1] / "web/public/models/realesr-general-wdn-x4v3.onnx"
    torch.onnx.export(
        model, torch.zeros(1, 3, 64, 64), target, opset_version=17, dynamo=False,
        input_names=["rgb"], output_names=["photo"],
        dynamic_axes={"rgb": {2: "height", 3: "width"}, "photo": {2: "height4", 3: "width4"}},
    )
    onnx.checker.check_model(str(target))
    print(hashlib.sha256(target.read_bytes()).hexdigest())
