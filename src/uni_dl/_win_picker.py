"""Windows folder picker subprocess. stdout contains only the selected path."""

import os
import sys


def choose(initial: str, title: str) -> str:
    import tkinter as tk
    from tkinter.filedialog import askdirectory

    owner = tk.Tk()
    try:
        # A withdrawn owner cannot keep the Windows shell dialog above Chrome.
        owner.overrideredirect(True)
        owner.geometry(f"1x1+{owner.winfo_pointerx()}+{owner.winfo_pointery()}")
        owner.attributes("-topmost", True, "-alpha", 0.01)
        owner.update()
        owner.focus_force()
        path = askdirectory(parent=owner, title=title, initialdir=initial if os.path.isdir(initial) else None)
        return os.path.normpath(path) if path else ""
    finally:
        owner.destroy()


if __name__ == "__main__":
    sys.stdout.buffer.write(choose(*sys.argv[1:]).encode("utf-8"))
