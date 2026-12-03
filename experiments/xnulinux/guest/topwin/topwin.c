// SPDX-License-Identifier: GPL-2.0-only
/*
 * ezil-poc topwin: provide the L1 table xnu.ko expects for the top window.
 *
 * xnu.ko's native path (run_m2b) links the hosted kernel at its own high
 * address (at least 0xffffffe000000000, inside TTBR1's top 512 GiB window)
 * and asks fki_window_l1() for the L1 table covering it. fki_window_l1()
 * only READS TTBR1's level-0 slot -- it never allocates the table -- so the
 * host kernel must already have one there.
 *
 * Upstream's tested hosts run Linux 7.0 kernels that evidently do. A stock
 * 48-bit arm64 kernel like this guest's 6.8 maps nothing there: the linear
 * map, the kernel image, vmalloc, the fixmap and vmemmap
 * (VMEMMAP_START 0xfffffc0000000000, level-0 slot 504) all sit below the top
 * window, so its slot stays empty and fki_window_l1() returns -ENOENT,
 * which is exactly where the first hosted boot stopped.
 *
 * This module provides the missing host contract: if the slot is empty,
 * install one zeroed page as its L1 table. It accepts a slot that is already
 * a table (the host provides one), refuses a slot holding anything else, and
 * never removes the entry on unload: the hosted kernel's own entries live in
 * that table from xnu.ko's insmod until it halts.
 *
 * The level-0 table is the kernel's own swapper_pg_dir, in the write-protected
 * part of the kernel image: the first version of this module read the slot
 * fine and took a kernel fault on the write. Stock kernels do not export
 * set_memory_ro/rw, so -- exactly like fki.ko, which cannot call
 * set_memory_x for the same reason -- the addresses are found once through
 * kallsyms via a kprobe. The protection is lifted for the one write and put
 * straight back.
 */
#include <linux/bits.h>
#include <linux/compiler.h>
#include <linux/gfp.h>
#include <linux/init.h>
#include <linux/kprobes.h>
#include <linux/mm.h>
#include <linux/module.h>
#include <linux/printk.h>
#include <asm/barrier.h>
#include <asm/page.h>
#include <asm/sysreg.h>

MODULE_LICENSE("GPL");

/*
 * The level-0 slot covering [0xffffff8000000000, 2^64). Every link address
 * xnu.ko accepts (>= 0xffffffe000000000) falls inside it, whichever kernel
 * collection was linked, so a constant is the whole contract.
 */
#define TOPWIN_SLOT 511

typedef unsigned long (*kallsyms_lookup_name_t)(const char *name);
typedef int (*set_memory_t)(unsigned long addr, int numpages);

/* register_kprobe resolves symbol names through kallsyms even when the
 * kernel does not export them; fki.ko finds set_memory_x the same way. */
static kallsyms_lookup_name_t __init lookup_kallsyms_fn(void)
{
	kallsyms_lookup_name_t fn;
	struct kprobe kp = {
		.symbol_name = "kallsyms_lookup_name",
	};

	if (register_kprobe(&kp))
		return NULL;
	fn = (kallsyms_lookup_name_t)kp.addr;
	unregister_kprobe(&kp);
	return fn;
}

static int __init topwin_init(void)
{
	kallsyms_lookup_name_t kallsyms_lookup_name_fn;
	set_memory_t set_memory_rw_fn, set_memory_ro_fn;
	u64 ttbr1 = read_sysreg(ttbr1_el1) & GENMASK_ULL(47, 1);
	u64 *l0 = phys_to_virt(ttbr1 & ~0xfffULL);
	u64 entry = READ_ONCE(l0[TOPWIN_SLOT]);
	struct page *page;
	u64 table;
	int err;

	pr_info("topwin: ttbr1 0x%llx, l0[%u] 0x%llx\n", ttbr1, TOPWIN_SLOT, entry);

	if ((entry & 3) == 3) {
		pr_info("topwin: the host already provides the top window's L1 table\n");
		return 0;
	}
	if (entry) {
		pr_err("topwin: l0[%u] is neither a table nor empty; refusing to touch it\n",
		       TOPWIN_SLOT);
		return -EPERM;
	}

	kallsyms_lookup_name_fn = lookup_kallsyms_fn();
	if (!kallsyms_lookup_name_fn) {
		pr_err("topwin: kallsyms_lookup_name is not reachable through a kprobe\n");
		return -ENOENT;
	}
	set_memory_rw_fn = (set_memory_t)kallsyms_lookup_name_fn("set_memory_rw");
	set_memory_ro_fn = (set_memory_t)kallsyms_lookup_name_fn("set_memory_ro");
	if (!set_memory_rw_fn || !set_memory_ro_fn) {
		pr_err("topwin: set_memory_ro/rw were not found\n");
		return -ENOENT;
	}

	page = alloc_pages(GFP_KERNEL | __GFP_ZERO, 0);
	if (!page)
		return -ENOMEM;
	table = page_to_phys(page);

	/* One write into the kernel's own level-0 table, with the protection
	 * it normally carries lifted for exactly that long. */
	err = set_memory_rw_fn((unsigned long)l0, 1);
	if (err) {
		pr_err("topwin: could not make the level-0 table writable: %d\n", err);
		return err;
	}
	l0[TOPWIN_SLOT] = table | 3;
	dsb(ishst);
	err = set_memory_ro_fn((unsigned long)l0, 1);
	if (err)
		pr_err("topwin: the level-0 table is left writable: %d\n", err);

	pr_info("topwin: installed the top window's L1 table at phys 0x%llx\n", table);
	return 0;
}

static void __exit topwin_exit(void)
{
	/* Deliberately empty; see the comment at the top of the file. */
}

module_init(topwin_init);
module_exit(topwin_exit);
