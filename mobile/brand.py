"""Rebuild the launcher icons from Kepos's existing vector mark."""
from pathlib import Path
import subprocess
from xml.etree import ElementTree

root = Path(__file__).resolve().parent
source = root.parent / "tools/qwen-runner/web/public/kepos.svg"
path = ElementTree.parse(source).find("{http://www.w3.org/2000/svg}path").attrib["d"]
android = root / "android/app/src/main/res/drawable/leaf.xml"
android.write_text(f'''<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp" android:height="108dp" android:viewportWidth="180" android:viewportHeight="180">
    <group android:translateX="40" android:translateY="40">
        <path android:fillColor="#70EAD1" android:pathData="{path}"/>
    </group>
</vector>
''')
icon = root / "ios/Kepos/Assets.xcassets/AppIcon.appiconset/Kepos.png"
svg = f'<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="-28 -28 156 156"><path d="{path}" fill="#70ead1"/></svg>'
subprocess.run(["rsvg-convert", "--background-color=#091114", "-o", str(icon)], input=svg.encode(), check=True)
