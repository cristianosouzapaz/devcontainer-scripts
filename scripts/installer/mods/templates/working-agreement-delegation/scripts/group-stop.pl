# Stops a run's process group and proves it gone: the one group stop of the mod, used by a run's own stop and by a host-lock
# holder's cleanup and reap.
#
#   perl group-stop.pl stop <record> [--proc <root>]
#       Stops the group the record names and exits 0 once it is proven gone, removing the record; on Linux it then stops every
#       process that left the group but still carries the run's token, and exits 0 only once those are gone too. Any other
#       outcome exits 1, keeps the record and prints one line on stderr: `<pgid> <reason>`, with `-` as the pgid of a record that
#       cannot be parsed. Either way, a scan that skipped processes whose environment it could not read names them in one line on stderr.
#   perl group-stop.pl classify <pgid> [--proc <root>]
#       Prints one `<pid> gone|live` line per member of the group, a pure read of the proc tree: nothing is signalled.
#
# The record is `<log>.pgid`, written whole by the run's wrapper, one `<key> <value>` line each: `pgid`, `token` (the run's
# WA_RUN, carried in every member's initial environment), `boot` (the boot id) and `pidns` (the pid namespace, empty on Darwin).
# --proc names the proc tree classification and the running boot id are read from, so a fixture tree stands in for /proc; signals
# always go to real processes.
#
# Loaded by host-lock.pl with `require`, which then calls GroupStop::stop and GroupStop::remove_run_files itself.
package GroupStop;

use strict;
use warnings;
use POSIX qw(EPERM ESRCH);

# why: a stopped group gets this many 50 ms looks after SIGTERM, time for its log readers to flush, before SIGKILL.
my $grace_ticks = 40;
# why: PF_EXITING in a task's flags (include/linux/sched.h): the task is past do_exit and no longer runs user code.
my $pf_exiting = 0x4;
# why: SIGKILL is signal 9, so its bit in a pending mask is bit 8.
my $sigkill_bit = 1 << 8;
# The processes the escaped-process scan skipped because their environment could not be read, by pid.
my %unreadable;
# why: the files a run's wrapper and its log close make beside the log; the log itself is kept.
my @run_suffixes = qw(.fifo-in .fifo-tail .output .output.chunk .output.next .overflow .tmp .pgid.tmp .pgid);

# is_darwin: tells whether the proc tree is ps's rather than /proc's.
sub is_darwin { return $^O eq 'darwin' }

# read_file <path>: returns a file's whole content, or undef when it cannot be read.
sub read_file {
	my ($path) = @_;
	open(my $handle, '<', $path) or return undef;
	local $/;
	# why: slurping an empty file gives '', so undef here is a failed read, which must never read as an empty file.
	my $text = <$handle>;
	close($handle);
	return $text;
}

# trim <text>: removes surrounding whitespace.
sub trim {
	my ($text) = @_;
	$text //= '';
	$text =~ s/^\s+|\s+$//g;
	return $text;
}

# current_boot <root>: names the running boot from the proc tree; dies when it cannot be read, since only two known, different
# ids show another boot.
sub current_boot {
	my ($root) = @_;
	my $boot = is_darwin() ? trim(scalar `sysctl -n kern.bootsessionuuid 2>/dev/null`) : trim(read_file("$root/sys/kernel/random/boot_id"));
	die "the running boot id cannot be read, so the record's boot is unknown\n" unless length $boot;
	return $boot;
}

# current_pidns: names this process's pid namespace, '' on Darwin, which has none.
sub current_pidns {
	return '' if is_darwin();
	return readlink('/proc/self/ns/pid') // '';
}

# read_record <path>: parses a group record into a hash, returns 'absent' when it does not exist, or undef when it cannot be read or parsed.
sub read_record {
	my ($path) = @_;
	return 'absent' unless -e $path || -l $path;
	my $text = read_file($path);
	return undef unless defined $text;
	my %record;
	for my $line (split /\n/, $text) {
		return undef unless $line =~ /^(pgid|token|boot|pidns) ?(.*)$/;
		$record{$1} = $2;
	}
	return undef unless defined $record{pgid} && $record{pgid} =~ /^\d+$/ && $record{pgid} > 1;
	return undef unless defined $record{token} && length $record{token} && defined $record{boot} && defined $record{pidns};
	return \%record;
}

# linux_stat <root> <pid>: reads a task's state, process group and flags from its stat, fields read after the last `)`, which
# ends the comm whatever it holds; returns nothing once the task is gone.
sub linux_stat {
	my ($root, $pid) = @_;
	my $text = read_file("$root/$pid/stat");
	return () unless defined $text && $text =~ /\)([^)]*)$/;
	my @fields = split ' ', $1;
	# why: after the comm, field 3 (state) is index 0, field 5 (pgrp) index 2 and field 9 (flags) index 6.
	return () unless @fields >= 7;
	return ($fields[0], $fields[2], $fields[6]);
}

# sigkill_pending <root> <pid>: tells whether SIGKILL is pending for the task or its thread group.
sub sigkill_pending {
	my ($root, $pid) = @_;
	my $text = read_file("$root/$pid/status") // '';
	for my $key (qw(SigPnd ShdPnd)) {
		next unless $text =~ /^$key:\s*([0-9a-fA-F]+)/m;
		# why: only the low word is needed, and reading all 16 digits would overflow a 32-bit perl.
		return 1 if hex(substr($1, -8)) & $sigkill_bit;
	}
	return 0;
}

# linux_member_state <root> <pid> <pgid>: names a task 'gone', 'live' or 'out' (no longer in the group, or ended).
sub linux_member_state {
	my ($root, $pid, $pgid) = @_;
	my ($state, $group, $flags) = linux_stat($root, $pid);
	return 'out' unless defined $state && $group == $pgid;
	return 'gone' if $state eq 'Z' || $state eq 'X' || ($flags & $pf_exiting) || sigkill_pending($root, $pid);
	return 'live';
}

# darwin_rows: lists every process as [pid, pgid, stat] from ps; dies when ps fails, since an empty table would read as no member.
sub darwin_rows {
	my @lines = `ps -A -o pid=,pgid=,stat= 2>/dev/null`;
	die "the process table could not be read (ps exited $?)\n" if $?;
	my @rows;
	for my $line (@lines) {
		push @rows, [$1, $2, $3] if $line =~ /^\s*(\d+)\s+(\d+)\s+(\S+)/;
	}
	return @rows;
}

# darwin_member_state <pid> <pgid>: names a process 'gone', 'live' or 'out' from ps, Z or E ("trying to exit") being gone.
sub darwin_member_state {
	my ($pid, $pgid) = @_;
	my ($row) = grep { $_->[0] == $pid } darwin_rows();
	return 'out' unless $row && $row->[1] == $pgid;
	return $row->[2] =~ /[ZE]/ ? 'gone' : 'live';
}

# member_state <root> <pid> <pgid>: names a task's state in the group, read again from the proc tree.
sub member_state {
	my ($root, $pid, $pgid) = @_;
	return is_darwin() ? darwin_member_state($pid, $pgid) : linux_member_state($root, $pid, $pgid);
}

# classify <root> <pgid>: lists the group's members as [pid, 'gone'|'live'] pairs, a pure read of the proc tree; dies when it cannot be read.
sub classify {
	my ($root, $pgid) = @_;
	if (is_darwin()) {
		return map { [$_->[0], $_->[2] =~ /[ZE]/ ? 'gone' : 'live'] } grep { $_->[1] == $pgid } darwin_rows();
	}
	# why: an unreadable process table holds no evidence of the group, so it is never read as one with no member.
	opendir(my $dir, $root) or die "the process table $root cannot be read: $!\n";
	my @pids = sort { $a <=> $b } grep { /^\d+$/ } readdir($dir);
	closedir($dir);
	my @members;
	for my $pid (@pids) {
		my $state = linux_member_state($root, $pid, $pgid);
		push @members, [$pid, $state] unless $state eq 'out';
	}
	return @members;
}

# carries_token <root> <pid> <token>: tells whether the task's initial environment holds WA_RUN=<token>; an unreadable one never does.
sub carries_token {
	my ($root, $pid, $token) = @_;
	my $wanted = "WA_RUN=$token";
	if (is_darwin()) {
		my $text = `ps -E -p $pid -o command= 2>/dev/null` // '';
		return $text =~ /(?:^|\s)\Q$wanted\E(?:\s|$)/ ? 1 : 0;
	}
	my $text = read_file("$root/$pid/environ");
	return 0 unless defined $text;
	return (grep { $_ eq $wanted } split /\0/, $text) ? 1 : 0;
}

# ancestors: lists this process and its ancestors from the real /proc, which a stop never signals.
sub ancestors {
	my @chain;
	my $pid = $$;
	while ($pid > 1 && !grep { $_ == $pid } @chain) {
		push @chain, $pid;
		my $text = read_file("/proc/$pid/stat");
		last unless defined $text && $text =~ /\)\s+\S+\s+(\d+)/;
		$pid = $1;
	}
	return @chain;
}

# escaped_pids <root> <token>: lists the live processes outside the stopper's ancestry whose initial environment holds WA_RUN=<token>;
# a process whose environment cannot be read, for any user, is skipped as not the run's and noted in %unreadable.
# Notes: failing closed on it would freeze the lock for good on a host with a long-lived non-dumpable process of the stopper's own user,
# such as root in a container without CAP_SYS_PTRACE, so such a descendant of the run is not reached (known-limits/runtime.md).
sub escaped_pids {
	my ($root, $token) = @_;
	my %own = map { $_ => 1 } ancestors();
	opendir(my $dir, $root) or die "the process table $root cannot be read: $!\n";
	my @pids = sort { $a <=> $b } grep { /^\d+$/ && !$own{$_} } readdir($dir);
	closedir($dir);
	my @found;
	for my $pid (@pids) {
		my ($state, undef, $flags) = linux_stat($root, $pid);
		next if !defined $state || $state eq 'Z' || $state eq 'X' || ($flags & $pf_exiting) || sigkill_pending($root, $pid);
		my $text = read_file("$root/$pid/environ");
		if (!defined $text) {
			$unreadable{$pid} = 1;
			next;
		}
		push @found, $pid if grep { $_ eq "WA_RUN=$token" } split /\0/, $text;
	}
	return @found;
}

# stop_escaped <record> <root> <pgid> <token>: once the group is gone, stops on Linux every process that left it but carries the run's
# token, then removes the record; returns ('gone'), or ('survivor', <pgid>, <reason>).
# Notes: a single pid lacks the group's reuse guarantee, so each one's token is read again right before its TERM and its KILL.
sub stop_escaped {
	my ($path, $root, $pgid, $token) = @_;
	if (!is_darwin()) {
		kill('TERM', $_) for escaped_pids($root, $token);
		for (1 .. $grace_ticks) {
			last unless escaped_pids($root, $token);
			select(undef, undef, undef, 0.05);
		}
		my @survivors = grep { !kill('KILL', $_) && $! == EPERM } escaped_pids($root, $token);
		my @running = grep { my $pid = $_; !grep { $_ == $pid } @survivors } escaped_pids($root, $token);
		my @parts;
		push @parts, 'processes ' . join(',', @survivors) . " carrying the run's token survive SIGKILL (not permitted)" if @survivors;
		push @parts, 'processes ' . join(',', @running) . " carrying the run's token may still run after SIGKILL" if @running;
		return ('survivor', $pgid, join('; ', @parts)) if @parts;
	}
	unlink $path;
	return ('gone');
}

# live_pids <root> <pgid>: lists the group's live members.
sub live_pids {
	my ($root, $pgid) = @_;
	return map { $_->[0] } grep { $_->[1] eq 'live' } classify($root, $pgid);
}

# stop <record> [<root>]: stops the group the record names; returns ('gone'), or ('unknown'|'survivor', <pgid>, <reason>).
# Notes: a pgid cannot be reused while any member lives (POSIX XBD 3, "Process Group Lifetime"), so a group whose live members
# carry the record's token is ours, and every member is signalled through the group, those that scrubbed their environment included.
sub stop {
	my ($path, $root) = @_;
	my @outcome = eval { stop_record($path, $root) };
	return @outcome unless $@;
	(my $reason = $@) =~ s/\n$//;
	my $record = read_record($path);
	return ('unknown', ref $record ? $record->{pgid} : '-', $reason);
}

# stop_record <record> [<root>]: stop's pass; dies when the process table cannot be read.
sub stop_record {
	my ($path, $root) = @_;
	$root //= '/proc';
	my $record = read_record($path);
	return ('gone') if defined $record && !ref $record;
	return ('unknown', '-', "its group record $path cannot be read") unless defined $record;
	my $pgid = $record->{pgid};
	# why: only a known boot can be another one, so a record whose boot id was never read leaves the group unknown; an empty pid namespace is Darwin's and matches.
	die "its record names no boot id, so whether its group still runs is unknown\n" unless length $record->{boot};
	# why: a record from another boot or another pid namespace names a group the kernel has already ended (known-limits/runtime.md), and its pgid may now be anyone's.
	if ($record->{boot} ne current_boot($root) || length $record->{pidns} && length current_pidns() && $record->{pidns} ne current_pidns()) {
		unlink $path;
		return ('gone');
	}
	my @live = live_pids($root, $pgid);
	return stop_escaped($path, $root, $pgid, $record->{token}) unless @live;
	return ('unknown', $pgid, 'its live members carry no token of the run that recorded it') unless grep { carries_token($root, $_, $record->{token}) } @live;
	return stop_escaped($path, $root, $pgid, $record->{token}) if !kill('TERM', -$pgid) && $! == ESRCH;
	for (1 .. $grace_ticks) {
		last unless live_pids($root, $pgid);
		select(undef, undef, undef, 0.05);
	}
	kill('KILL', -$pgid);
	my (@survivors, @running);
	for my $pid (live_pids($root, $pgid)) {
		next unless member_state($root, $pid, $pgid) eq 'live';
		if (kill('KILL', $pid)) {
			push @running, $pid if member_state($root, $pid, $pgid) eq 'live';
			next;
		}
		push @survivors, $pid if $! == EPERM;
	}
	if (@survivors || @running) {
		my @parts;
		push @parts, 'members ' . join(',', @survivors) . ' survive SIGKILL (not permitted)' if @survivors;
		push @parts, 'members ' . join(',', @running) . ' may still run after SIGKILL' if @running;
		return ('survivor', $pgid, join('; ', @parts));
	}
	return stop_escaped($path, $root, $pgid, $record->{token});
}

# remove_run_files <record>: removes the working files of the run whose record path is `<log>.pgid`, the log kept.
sub remove_run_files {
	my ($path) = @_;
	(my $log = $path) =~ s/\.pgid$//;
	unlink map { "$log$_" } @run_suffixes;
}

# main <args>: runs the command line's mode.
sub main {
	my ($mode, $target, @rest) = @_;
	my $root = '/proc';
	while (@rest) {
		my $name = shift @rest;
		die "group-stop: unknown option $name\n" unless $name eq '--proc' && @rest;
		$root = shift @rest;
	}
	die "usage: group-stop.pl stop <record> | classify <pgid> [--proc <root>]\n" unless defined $mode && defined $target;
	if ($mode eq 'classify') {
		my @members = eval { classify($root, $target) };
		if ($@) {
			print STDERR "group-stop: $@";
			return 1;
		}
		print "$_->[0] $_->[1]\n" for @members;
		return 0;
	}
	die "group-stop: unknown mode $mode\n" unless $mode eq 'stop';
	my ($outcome, $pgid, $reason) = stop($target, $root);
	print STDERR 'group-stop: skipped processes ' . join(',', sort { $a <=> $b } keys %unreadable) . " as unreadable: their environment cannot be read\n" if %unreadable;
	return 0 if $outcome eq 'gone';
	print STDERR "$pgid $reason\n";
	return 1;
}

exit(main(@ARGV)) unless caller;
1;
